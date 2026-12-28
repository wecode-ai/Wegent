// Read cumulative process CPU time without ps's centisecond rounding.
#include <inttypes.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
    // proc_pid_rusage reports Mach absolute ticks, including on Apple Silicon.
    mach_timebase_info_data_t scale;
    if (mach_timebase_info(&scale) != KERN_SUCCESS) return 1;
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
