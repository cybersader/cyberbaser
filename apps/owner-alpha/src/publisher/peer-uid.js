import { dlopen, FFIType, ptr } from 'bun:ffi';

let libc;
// Synchronous on the accepted socket, before installing any frame reader.
// A peer in a sibling container's PID namespace can have a translated PID
// of zero. Its UID still comes from Linux, not the request or socket group.
export function linuxPeer(socket) {
  const fd = socket?._handle?.fd;
  if (process.platform !== 'linux' || !Number.isInteger(fd) || fd < 0 || fd > 0x7fffffff) return null;
  libc ??= dlopen('libc.so.6', { getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } });
  const credentials = new Int32Array(3), len = new Uint32Array([credentials.byteLength]);
  if (libc.symbols.getsockopt(fd, 1, 17, ptr(credentials), ptr(len)) !== 0 // SOL_SOCKET, SO_PEERCRED
    || len[0] !== credentials.byteLength || credentials[0] < 0 || credentials[1] < 0) return null;
  return { pid: credentials[0], uid: credentials[1] };
}

export const peerUid = (socket) => linuxPeer(socket)?.uid ?? null;
