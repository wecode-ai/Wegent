//! Capture descendants before a background process can start running.

use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::OnceLock,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, ERROR_MORE_DATA, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
            JobObjectBasicAccountingInformation, JobObjectBasicProcessIdList,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
            JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{
            OpenProcess, WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE,
        },
    },
};

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtResumeProcess(process: *mut std::ffi::c_void) -> i32;
}

pub(super) struct WindowsJob {
    handle: OwnedHandle,
    termination: OnceLock<io::Result<Vec<OwnedHandle>>>,
}

impl WindowsJob {
    pub(super) fn create() -> io::Result<Self> {
        // Null security attributes produce a non-inheritable, process-owned handle.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // The successful creation transferred one unique handle to this owner.
        let job = Self {
            handle: unsafe { OwnedHandle::from_raw_handle(handle) },
            termination: OnceLock::new(),
        };
        job.set_limits(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0)?;
        Ok(job)
    }

    fn set_limits(&self, flags: u32, active_process_limit: u32) -> io::Result<()> {
        // This Win32 POD record accepts zeroes for every unused limit and counter.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = flags;
        limits.BasicLimitInformation.ActiveProcessLimit = active_process_limit;
        // The record remains live for the synchronous call and matches its declared size.
        if unsafe {
            SetInformationJobObject(
                self.handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(super) fn preserve_descendants(&self) -> io::Result<()> {
        self.set_limits(0, 0)
    }

    pub(super) fn assign_and_resume(&self, child: &tokio::process::Child) -> io::Result<()> {
        let process = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("The suspended process handle is unavailable"))?;
        // Both borrowed handles remain owned throughout assignment and resumption.
        if unsafe { AssignProcessToJobObject(self.handle.as_raw_handle(), process) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // The child was created suspended, so it cannot create unowned descendants.
        let status = unsafe { NtResumeProcess(process) };
        if status < 0 {
            return Err(io::Error::other(format!(
                "Cannot resume contained process: NTSTATUS {status:#x}"
            )));
        }
        Ok(())
    }

    pub(super) fn terminate(&self) -> io::Result<()> {
        self.termination
            .get_or_init(|| {
                // Stop further child creation before recording handles. The snapshot
                // is complemented by a final accounting check after its handles close.
                let members = self
                    .set_limits(
                        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
                        1,
                    )
                    .and_then(|()| self.member_handles());
                self.request_termination().and(members)
            })
            .as_ref()
            .map(|_| ())
            .map_err(copy_error)
    }

    fn request_termination(&self) -> io::Result<()> {
        // The job retains its membership even after its root process has exited.
        if unsafe { TerminateJobObject(self.handle.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(super) async fn terminate_and_wait(&mut self) -> io::Result<()> {
        self.terminate()?;
        tokio::time::timeout(Duration::from_secs(5), async {
            let members = self.terminated_members()?;
            for process in members.iter() {
                loop {
                    match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
                        WAIT_OBJECT_0 => break,
                        WAIT_TIMEOUT => tokio::time::sleep(Duration::from_millis(20)).await,
                        _ => return Err(io::Error::last_os_error()),
                    }
                }
            }
            // Process references can keep the Job's active count nonzero after exit.
            members.clear();
            while self.active_processes()? != 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Ok(())
        })
        .await
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "Windows process job is still active",
            )
        })?
    }

    pub(super) fn terminate_and_wait_blocking(&mut self) -> io::Result<()> {
        self.terminate()?;
        let members = self.terminated_members()?;
        for process in members.iter() {
            // Retain ownership resources until Windows confirms each process exit.
            if unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
                return Err(io::Error::last_os_error());
            }
        }
        members.clear();
        while self.active_processes()? != 0 {
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    }

    fn terminated_members(&mut self) -> io::Result<&mut Vec<OwnedHandle>> {
        self.termination
            .get_mut()
            .ok_or_else(|| io::Error::other("Windows process job termination was not requested"))?
            .as_mut()
            .map_err(|error| copy_error(error))
    }

    fn active_processes(&self) -> io::Result<u32> {
        // Keep the Job query handle until every member, including one omitted from
        // the PID snapshot, has exited and released its process references.
        let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe {
            QueryInformationJobObject(
                self.handle.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                std::ptr::addr_of_mut!(accounting).cast(),
                std::mem::size_of_val(&accounting) as u32,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(accounting.ActiveProcesses)
    }

    fn member_handles(&self) -> io::Result<Vec<OwnedHandle>> {
        // Use a pointer-sized buffer to align the variable-length Windows record.
        const HEADER_WORDS: usize =
            std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList)
                / std::mem::size_of::<usize>();
        let mut buffer = vec![0usize; HEADER_WORDS + 16];
        loop {
            let bytes = u32::try_from(std::mem::size_of_val(buffer.as_slice()))
                .map_err(|_| io::Error::other("Windows process job member list is too large"))?;
            let success = unsafe {
                QueryInformationJobObject(
                    self.handle.as_raw_handle(),
                    JobObjectBasicProcessIdList,
                    buffer.as_mut_ptr().cast(),
                    bytes,
                    std::ptr::null_mut(),
                )
            };
            let header = unsafe { &*buffer.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() };
            if success != 0 {
                let members = buffer[HEADER_WORDS..]
                    .get(..header.NumberOfProcessIdsInList as usize)
                    .ok_or_else(|| io::Error::other("Invalid Windows process job member count"))?;
                return members
                    .iter()
                    .filter_map(|&pid| self.open_member(pid as u32).transpose())
                    .collect();
            }
            let error = io::Error::last_os_error();
            let required = HEADER_WORDS + header.NumberOfAssignedProcesses as usize;
            if error.raw_os_error() != Some(ERROR_MORE_DATA as i32) || required <= buffer.len() {
                return Err(error);
            }
            buffer.resize(required, 0);
        }
    }

    fn open_member(&self, pid: u32) -> io::Result<Option<OwnedHandle>> {
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if raw.is_null() {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                Ok(None)
            } else {
                Err(error)
            };
        }
        let process = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut member = 0;
        if unsafe {
            IsProcessInJob(
                process.as_raw_handle(),
                self.handle.as_raw_handle(),
                &mut member,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok((member != 0).then_some(process))
    }
}

fn copy_error(error: &io::Error) -> io::Error {
    io::Error::new(error.kind(), error.to_string())
}
