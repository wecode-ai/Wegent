// Read cumulative process CPU time without ps's centisecond rounding.
#include <inttypes.h>
#include <libproc.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Keep only aggregate tick counters. A failed host read must not discard the
// thread samples or make a busy runner appear idle.
static void host_ticks(host_t host, int64_t *busy, int64_t *idle) {
    natural_t cpus;
    processor_info_array_t data;
    mach_msg_type_number_t count;
    *busy = *idle = -1;
    if (host_processor_info(host, PROCESSOR_CPU_LOAD_INFO, &cpus, &data, &count) != KERN_SUCCESS)
        return;
    if (cpus && count == cpus * PROCESSOR_CPU_LOAD_INFO_COUNT) {
        processor_cpu_load_info_t load = (processor_cpu_load_info_t)data;
        *busy = *idle = 0;
        for (natural_t i = 0; i < cpus; ++i) {
            const unsigned int *ticks = load[i].cpu_ticks;
            *busy += (int64_t)ticks[CPU_STATE_USER] + ticks[CPU_STATE_SYSTEM] + ticks[CPU_STATE_NICE];
            *idle += ticks[CPU_STATE_IDLE];
        }
    }
    vm_deallocate(mach_task_self(), (vm_address_t)data, count * sizeof(*data));
}

// Use the same monotonic clock as Chromium on macOS. Compare CPU deltas on the
// input thread and the entire renderer even when both samples report runnable.
static int sample_input(int pid, uint64_t tid, mach_timebase_info_data_t scale) {
    if (pid <= 0 || !tid) return 1;
    struct pollfd input = {.fd = 0, .events = POLLIN};
    host_t host = mach_host_self();
    int status = 0;
    for (int i = 0; i < 500; ++i) {
        struct proc_threadinfo thread;
        struct proc_taskinfo task;
        uint64_t begin = mach_absolute_time();
        if (proc_pidinfo(pid, PROC_PIDTHREADID64INFO, tid, &thread, sizeof thread) != sizeof thread ||
            proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &task, sizeof task) != sizeof task) {
            status = 1;
            break;
        }
        int64_t busy, idle;
        host_ticks(host, &busy, &idle);
        uint64_t end = mach_absolute_time();
        // Thread time is already in ns. Task time uses Mach absolute ticks.
        uint64_t task_ticks = task.pti_total_user + task.pti_total_system;
        printf("[%" PRIu64 ",%" PRIu64 ",%d,%d,%d,%d,%" PRIu64 ",%" PRIu64
               ",%d,%d,%d,%" PRId64 ",%" PRId64 "]\n",
               (uint64_t)((__uint128_t)begin * scale.numer / scale.denom / 1000),
               (uint64_t)((__uint128_t)end * scale.numer / scale.denom / 1000),
               thread.pth_run_state, thread.pth_curpri, task.pti_faults, task.pti_pageins,
               thread.pth_user_time + thread.pth_system_time,
               (uint64_t)((__uint128_t)task_ticks * scale.numer / scale.denom),
               task.pti_numrunning, task.pti_csw, task.pti_priority, busy, idle);
        // The controller closes stdin at the streaming CPU boundary or on error.
        int result = poll(&input, 1, 10);
        if (result != 0) {
            status = result < 0;
            break;
        }
    }
    mach_port_deallocate(mach_task_self(), host);
    return status;
}

int main(int argc, char **argv) {
    // proc_pid_rusage reports Mach absolute ticks, including on Apple Silicon.
    mach_timebase_info_data_t scale;
    if (mach_timebase_info(&scale) != KERN_SUCCESS) return 1;
    if (argc == 4 && strcmp(argv[1], "--input") == 0) {
        return sample_input(atoi(argv[2]), strtoull(argv[3], NULL, 10), scale);
    }
    for (int i = 1; i < argc; ++i) {
        int pid = atoi(argv[i]);
        struct rusage_info_v0 usage;
        if (pid <= 0 || proc_pid_rusage(pid, RUSAGE_INFO_V0, (rusage_info_t *)&usage) != 0) {
            fprintf(stderr, "Cannot read CPU usage for PID %s\n", argv[i]);
            return 1;
        }
        printf("%d %" PRIu64 " %" PRIu64 "\n", pid,
               (uint64_t)((__uint128_t)usage.ri_user_time * scale.numer / scale.denom),
               (uint64_t)((__uint128_t)usage.ri_system_time * scale.numer / scale.denom));
    }
    return 0;
}
