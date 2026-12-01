// Is this host name or address on this computer? Shared by the leaves probe (leaves-probe.ts) and its report (leaves.ts).
// Only loopback counts: "localhost", 127.x.x.x, ::1 and ::ffff:127.x.x.x. A private network address (10.x, 192.168.x) is
// another machine, so it counts as leaving. 0.0.0.0 is not an address of another machine but also not a destination: it counts as outside.
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
  if (h === "localhost" || h === "::1") return true; // exact name only: x.localhost goes to the real resolver
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && [m[1], m[2], m[3]].every((x) => Number(x) <= 255);
}
