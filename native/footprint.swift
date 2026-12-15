// Every process's memory as Activity Monitor counts it ("phys footprint"):
// resident memory plus compressed memory plus GPU memory. `ps` RSS misses the
// last two, so a model on the GPU showed 450 MB while it held 24 GB.
// Prints `pid kb` per line. Processes we may not read (root's) are skipped;
// the caller keeps their `ps` number.
import Darwin

let n = proc_listallpids(nil, 0)
var pids = [pid_t](repeating: 0, count: Int(n) + 64)
let got = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
var out = ""
for pid in pids.prefix(Int(max(got, 0))) where pid > 0 {
  var info = rusage_info_v2()
  let ok = withUnsafeMutablePointer(to: &info) {
    $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V2, $0) }
  }
  if ok == 0 { out += "\(pid) \(info.ri_phys_footprint / 1024)\n" }
}
print(out, terminator: "")
