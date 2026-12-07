import { execFileSync } from "node:child_process";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { parseFrontmatter, stripFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import type { SessionSkillEntry } from "@marisa/shared";
import { RpcError } from "./rpc-transport.js";

export const WORKSPACE_SKILL_SOURCES = [".pi", ".agents", ".claude"] as const;
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_DISCOVERED_SKILLS = 256;
const HELPER_TIMEOUT_MS = 5_000;

export interface WorkspaceSkillRef {
  name: string;
  relPath: string;
  filePath: string;
  baseDir: string;
}

export interface DiscoveredWorkspaceSkill {
  skill: Skill;
  ref: WorkspaceSkillRef;
}

export interface WorkspaceSkillHandle {
  readonly cwd: string;
  readonly realCwd: string;
  readonly rootFd?: number;
  readonly windowsRootId?: string;
  close(): void;
}

export type PosixContainmentBackend = "python3" | "perl" | "python";

type CachedPosixBackend = { kind: PosixContainmentBackend; executable: string } | { kind: "none" };
let cachedPosixBackend: CachedPosixBackend | undefined;

export function isLexicallyWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function validateRelativeSkillPath(relPath: string): string[] {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) {
    throw new RpcError(-32602, "Workspace skill path is outside the working directory");
  }
  const parts = relPath.split("/");
  if (parts.length === 0 || parts.some(part => part === "" || part === "." || part === "..")) {
    throw new RpcError(-32602, "Workspace skill path is outside the working directory");
  }
  return parts;
}

export function openWorkspaceSkillHandle(
  cwd: string,
  options?: { posixBackend?: PosixContainmentBackend },
): WorkspaceSkillHandle {
  const realCwd = realpathSync(cwd);
  if (process.platform === "win32") {
    let windowsRootId: string | undefined;
    try {
      const id = runWindowsHelper({
        MARISA_WS_MODE: "open",
        MARISA_WS_ROOT: realCwd,
      }).toString("ascii").trim();
      if (id) windowsRootId = id;
    } catch {
      // Fail closed if the Windows containment helper cannot verify the root path.
      windowsRootId = undefined;
    }
    return { cwd, realCwd, windowsRootId, close() {} };
  }
  const dirFlag = fsConstants.O_DIRECTORY ?? 0;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let rootFd: number;
  try {
    rootFd = openSync(realCwd, fsConstants.O_RDONLY | dirFlag | noFollow);
  } catch {
    // Fail closed for workspace skills without blocking folder session startup.
    return { cwd, realCwd, close() {} };
  }
  try {
    if (!fstatSync(rootFd).isDirectory()) {
      closeSync(rootFd);
      return { cwd, realCwd, close() {} };
    }
    if (!options?.posixBackend && probePosixBackend().kind === "none") {
      // Fail closed for workspace skills without breaking sessions on minimal containers.
      closeSync(rootFd);
      return { cwd, realCwd, close() {} };
    }
    // Verify rootFd matches a symlink-free openat walk from "/" to realCwd,
    // eliminating any realpathSync -> openSync ancestor swap window.
    verifyPosixRootFd(rootFd, realCwd, options?.posixBackend);
  } catch {
    // Fail closed for workspace skills (e.g. non-listable ancestor or race) while keeping the session usable.
    try { closeSync(rootFd); } catch { /* Already closed. */ }
    return { cwd, realCwd, close() {} };
  }
  let closed = false;
  return {
    cwd,
    realCwd,
    rootFd,
    close() {
      if (closed) return;
      closed = true;
      try { closeSync(rootFd); } catch { /* Already closed. */ }
    },
  };
}

const PYTHON_HELPER = `
import os, stat, sys

ROOT_FD = 3
MAX_DEPTH = 16
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
TRAVERSE_FLAGS = getattr(os, "O_PATH", getattr(os, "O_SEARCH", os.O_RDONLY)) | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

def check_name(name):
    if not name or name in (".", "..") or "/" in name or "\\x00" in name:
        raise OSError("invalid segment")

def open_dir(parent_fd, name, flags=DIR_FLAGS):
    check_name(name)
    return os.open(name, flags, dir_fd=parent_fd)

def read_reg(parent_fd, name, max_bytes):
    check_name(name)
    fd = os.open(name, FILE_FLAGS, dir_fd=parent_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError("not a regular file")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, min(65536, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise OSError("file too large")
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)

mode = sys.argv[1]
out = sys.stdout.buffer

if mode == "verify-root":
    target = sys.argv[2]
    if not target.startswith("/") or "\\x00" in target:
        sys.exit(2)
    parts = [p for p in target.split("/") if p]
    if any(p in (".", "..") for p in parts):
        sys.exit(2)
    root_flags = TRAVERSE_FLAGS if parts else (os.O_RDONLY | os.O_DIRECTORY)
    cur = os.open("/", root_flags)
    try:
        for i, part in enumerate(parts):
            flags = DIR_FLAGS if i == len(parts) - 1 else TRAVERSE_FLAGS
            nxt = open_dir(cur, part, flags)
            os.close(cur)
            cur = nxt
        walked = os.fstat(cur)
        pinned = os.fstat(ROOT_FD)
        if not stat.S_ISDIR(walked.st_mode) or not stat.S_ISDIR(pinned.st_mode):
            sys.exit(3)
        if walked.st_dev != pinned.st_dev or walked.st_ino != pinned.st_ino:
            sys.exit(3)
    finally:
        os.close(cur)
elif mode == "read":
    rel = sys.argv[2]
    max_bytes = int(sys.argv[3])
    parts = rel.split("/")
    if not parts or any(p in ("", ".", "..") or "\\x00" in p for p in parts):
        sys.exit(2)
    cur = ROOT_FD
    try:
        for part in parts[:-1]:
            nxt = open_dir(cur, part)
            if cur != ROOT_FD:
                os.close(cur)
            cur = nxt
        data = read_reg(cur, parts[-1], max_bytes)
        out.write(data)
    finally:
        if cur != ROOT_FD:
            os.close(cur)
elif mode == "discover":
    max_bytes = int(sys.argv[2])
    max_files = int(sys.argv[3])
    visited = set()
    emitted = 0

    def emit(rel_path, data):
        global emitted
        if emitted >= max_files:
            return
        out.write(rel_path.encode("utf-8") + b"\\x00" + str(len(data)).encode("ascii") + b"\\x00" + data)
        emitted += 1

    def walk(dir_fd, prefix, is_root, depth):
        if depth > MAX_DEPTH or emitted >= max_files:
            return
        st = os.fstat(dir_fd)
        key = (st.st_dev, st.st_ino, is_root)
        if key in visited:
            return
        visited.add(key)
        try:
            names = sorted(os.listdir(dir_fd))
        except OSError:
            return
        if "SKILL.md" in names:
            try:
                data = read_reg(dir_fd, "SKILL.md", max_bytes)
                emit(prefix + "/SKILL.md", data)
                return
            except OSError:
                pass
        for name in names:
            if emitted >= max_files:
                return
            if name.startswith(".") or name == "node_modules":
                continue
            if is_root and name.endswith(".md"):
                try:
                    data = read_reg(dir_fd, name, max_bytes)
                    emit(prefix + "/" + name, data)
                    continue
                except OSError:
                    pass
            try:
                sub_fd = open_dir(dir_fd, name)
            except OSError:
                continue
            try:
                walk(sub_fd, prefix + "/" + name, False, depth + 1)
            finally:
                os.close(sub_fd)

    for source in (".pi", ".agents", ".claude"):
        if emitted >= max_files:
            break
        try:
            dot_fd = open_dir(ROOT_FD, source)
        except OSError:
            continue
        try:
            skills_fd = open_dir(dot_fd, "skills")
        except OSError:
            os.close(dot_fd)
            continue
        os.close(dot_fd)
        try:
            walk(skills_fd, source + "/skills", True, 0)
        finally:
            os.close(skills_fd)
else:
    sys.exit(2)
`;

const PERL_HELPER = `
use strict;
use warnings;
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK O_DIRECTORY :mode);

my $DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK;
my $FILE_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
my $MAX_DEPTH = 16;

open(my $ROOT, "<&=", 3) or die "open root fd: $!";
binmode STDOUT;

sub check_name {
    my ($name) = @_;
    die "invalid segment" if !defined($name) || $name eq '' || $name eq '.' || $name eq '..' || index($name, '/') >= 0 || index($name, "\\0") >= 0;
}

sub open_dir_rel {
    my ($parent, $name) = @_;
    check_name($name);
    chdir($parent) or die "chdir parent: $!";
    sysopen(my $dir, $name, $DIR_FLAGS) or die "open dir: $!";
    my @st = stat($dir);
    die "not a directory" unless @st && S_ISDIR($st[2]);
    return $dir;
}

sub read_reg_rel {
    my ($parent, $name, $max_bytes) = @_;
    check_name($name);
    chdir($parent) or die "chdir parent: $!";
    sysopen(my $fh, $name, $FILE_FLAGS) or die "open file: $!";
    my @st = stat($fh);
    die "not a regular file" unless @st && S_ISREG($st[2]);
    my $buf = '';
    while (1) {
        my $want = $max_bytes - length($buf) + 1;
        $want = 65536 if $want > 65536;
        my $n = sysread($fh, my $chunk, $want);
        die "read: $!" unless defined $n;
        last if $n == 0;
        $buf .= $chunk;
        die "file too large" if length($buf) > $max_bytes;
    }
    close($fh);
    return $buf;
}

my $mode = shift @ARGV // '';
if ($mode eq 'verify-root') {
    my ($target) = @ARGV;
    die "invalid target" if !defined($target) || substr($target, 0, 1) ne '/' || index($target, "\\0") >= 0;
    my @parts = grep { $_ ne '' } split(m{/}, $target);
    die "invalid segment" if grep { $_ eq '.' || $_ eq '..' } @parts;
    sysopen(my $cur, '/', O_RDONLY | O_DIRECTORY | O_NONBLOCK) or die "open /: $!";
    for my $part (@parts) {
        $cur = open_dir_rel($cur, $part);
    }
    my @walked = stat($cur);
    my @pinned = stat($ROOT);
    die "root mismatch" unless @walked && @pinned && S_ISDIR($walked[2]) && S_ISDIR($pinned[2]);
    die "root mismatch" unless $walked[0] == $pinned[0] && $walked[1] == $pinned[1];
} elsif ($mode eq 'read') {
    my ($rel, $max_bytes) = @ARGV;
    my @parts = split(m{/}, $rel // '', -1);
    die "invalid path" if !@parts || grep { $_ eq '' || $_ eq '.' || $_ eq '..' || index($_, "\\0") >= 0 } @parts;
    my $leaf = pop @parts;
    my $cur = $ROOT;
    for my $part (@parts) {
        $cur = open_dir_rel($cur, $part);
    }
    my $data = read_reg_rel($cur, $leaf, int($max_bytes));
    print $data or die "write: $!";
} elsif ($mode eq 'discover') {
    my ($max_bytes, $max_files) = (int($ARGV[0]), int($ARGV[1]));
    my %visited;
    my $emitted = 0;

    my $emit = sub {
        my ($rel_path, $data) = @_;
        return if $emitted >= $max_files;
        print $rel_path . "\\0" . length($data) . "\\0" . $data or die "write: $!";
        $emitted++;
    };

    my $walk;
    $walk = sub {
        my ($dir, $prefix, $is_root, $depth) = @_;
        return if $depth > $MAX_DEPTH || $emitted >= $max_files;
        my @st = stat($dir);
        return unless @st && S_ISDIR($st[2]);
        my $key = "$st[0]:$st[1]:$is_root";
        return if $visited{$key}++;
        chdir($dir) or return;
        opendir(my $dh, '.') or return;
        my @names = sort readdir($dh);
        closedir($dh);

        if (grep { $_ eq 'SKILL.md' } @names) {
            my $data = eval { read_reg_rel($dir, 'SKILL.md', $max_bytes) };
            if (defined $data) {
                $emit->("$prefix/SKILL.md", $data);
                return;
            }
        }
        for my $name (@names) {
            return if $emitted >= $max_files;
            next if $name =~ /^\\./ || $name eq 'node_modules';
            if ($is_root && $name =~ /\\.md$/) {
                my $data = eval { read_reg_rel($dir, $name, $max_bytes) };
                if (defined $data) {
                    $emit->("$prefix/$name", $data);
                    next;
                }
            }
            my $sub = eval { open_dir_rel($dir, $name) };
            next unless defined $sub;
            $walk->($sub, "$prefix/$name", 0, $depth + 1);
            close($sub);
        }
    };

    for my $source ('.pi', '.agents', '.claude') {
        last if $emitted >= $max_files;
        my $dot = eval { open_dir_rel($ROOT, $source) };
        next unless defined $dot;
        my $skills = eval { open_dir_rel($dot, 'skills') };
        close($dot);
        next unless defined $skills;
        $walk->($skills, "$source/skills", 1, 0);
        close($skills);
    }
} else {
    die "unknown mode";
}
`;

const WINDOWS_HELPER = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class MarisaContainedFs {
    const uint FILE_LIST_DIRECTORY = 0x0001;
    const uint FILE_TRAVERSE = 0x0020;
    const uint FILE_READ_DATA = 0x0001;
    const uint FILE_READ_ATTRIBUTES = 0x0080;
    const uint SYNCHRONIZE = 0x00100000;
    const uint FILE_SHARE_ALL = 0x00000007;
    const uint OPEN_EXISTING = 3;
    const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    const uint FILE_OPEN = 1;
    const uint FILE_DIRECTORY_FILE = 0x00000001;
    const uint FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020;
    const uint FILE_NON_DIRECTORY_FILE = 0x00000040;
    const uint FILE_OPEN_REPARSE_POINT = 0x00200000;
    const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
    const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    const uint FILE_TYPE_DISK = 1;
    const uint OBJ_CASE_INSENSITIVE = 0x00000040;
    const int STATUS_NO_MORE_FILES = unchecked((int)0x80000006);

    [StructLayout(LayoutKind.Sequential)]
    struct UNICODE_STRING {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct OBJECT_ATTRIBUTES {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_STATUS_BLOCK {
        public IntPtr Status;
        public IntPtr Information;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BY_HANDLE_FILE_INFORMATION {
        public uint FileAttributes;
        public uint CreationTimeLow;
        public uint CreationTimeHigh;
        public uint LastAccessTimeLow;
        public uint LastAccessTimeHigh;
        public uint LastWriteTimeLow;
        public uint LastWriteTimeHigh;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION info);

    [DllImport("kernel32.dll")]
    static extern uint GetFileType(IntPtr hFile);

    [DllImport("ntdll.dll")]
    static extern int NtCreateFile(out IntPtr fileHandle, uint desiredAccess, ref OBJECT_ATTRIBUTES objectAttributes, out IO_STATUS_BLOCK ioStatusBlock, IntPtr allocationSize, uint fileAttributes, uint shareAccess, uint createDisposition, uint createOptions, IntPtr eaBuffer, uint eaLength);

    [DllImport("ntdll.dll")]
    static extern int NtQueryDirectoryFile(IntPtr fileHandle, IntPtr ev, IntPtr apcRoutine, IntPtr apcContext, out IO_STATUS_BLOCK ioStatusBlock, IntPtr fileInformation, uint length, int fileInformationClass, [MarshalAs(UnmanagedType.U1)] bool returnSingleEntry, IntPtr fileName, [MarshalAs(UnmanagedType.U1)] bool restartScan);

    static void CheckSegment(string name) {
        if (string.IsNullOrEmpty(name) || name == "." || name == ".." || name.IndexOfAny(new[] { '/', '\\\\', ':', '\\0' }) >= 0) {
            throw new IOException("Invalid path segment");
        }
    }

    static void ParseWindowsRoot(string rootPath, out string volumeRoot, out string[] segments) {
        string p = rootPath.Replace('/', '\\\\');
        if (p.StartsWith(@"\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) {
            string[] parts = p.Substring(8).Split(new[] { '\\\\' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2) throw new IOException("Invalid UNC root");
            CheckSegment(parts[0]);
            CheckSegment(parts[1]);
            volumeRoot = @"\\\\?\\UNC\\" + parts[0] + @"\\" + parts[1] + @"\\";
            segments = new string[parts.Length - 2];
            Array.Copy(parts, 2, segments, 0, segments.Length);
            return;
        }
        if (p.StartsWith(@"\\\\", StringComparison.Ordinal) && !p.StartsWith(@"\\\\?\\", StringComparison.Ordinal)) {
            string[] parts = p.Substring(2).Split(new[] { '\\\\' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2) throw new IOException("Invalid UNC root");
            CheckSegment(parts[0]);
            CheckSegment(parts[1]);
            volumeRoot = @"\\\\?\\UNC\\" + parts[0] + @"\\" + parts[1] + @"\\";
            segments = new string[parts.Length - 2];
            Array.Copy(parts, 2, segments, 0, segments.Length);
            return;
        }
        if (p.StartsWith(@"\\\\?\\", StringComparison.Ordinal)) {
            p = p.Substring(4);
        }
        if (p.Length < 2 || p[1] != ':' || !char.IsLetter(p[0])) {
            throw new IOException("Unsupported root path");
        }
        volumeRoot = @"\\\\?\\" + p.Substring(0, 2) + @"\\";
        string rest = p.Length > 2 ? p.Substring(2) : "";
        segments = rest.Split(new[] { '\\\\' }, StringSplitOptions.RemoveEmptyEntries);
    }

    static string FormatFileId(BY_HANDLE_FILE_INFORMATION info) {
        return info.VolumeSerialNumber.ToString() + ":" + info.FileIndexHigh.ToString() + ":" + info.FileIndexLow.ToString();
    }

    static IntPtr OpenRoot(string rootPath, string expectedRootId, out string actualRootId) {
        string volumeRoot;
        string[] segments;
        ParseWindowsRoot(rootPath, out volumeRoot, out segments);
        uint rootAccess = (segments.Length > 0 ? FILE_TRAVERSE : FILE_LIST_DIRECTORY) | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
        IntPtr cur = CreateFileW(volumeRoot, rootAccess, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (cur == IntPtr.Zero || cur == new IntPtr(-1)) throw new IOException("Unable to open volume root");
        try {
            BY_HANDLE_FILE_INFORMATION info;
            if (!GetFileInformationByHandle(cur, out info) || (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 || (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
                throw new IOException("Volume root is not a contained directory");
            }
            for (int i = 0; i < segments.Length; i++) {
                bool isFinal = i == segments.Length - 1;
                IntPtr next = OpenChild(cur, segments[i], true, out info, isFinal);
                CloseHandle(cur);
                cur = next;
            }
            actualRootId = FormatFileId(info);
            if (!string.IsNullOrEmpty(expectedRootId) && actualRootId != expectedRootId) {
                throw new IOException("Workspace root identity changed");
            }
            IntPtr result = cur;
            cur = IntPtr.Zero;
            return result;
        } finally {
            if (cur != IntPtr.Zero) CloseHandle(cur);
        }
    }

    static IntPtr OpenChild(IntPtr parent, string name, bool dir, out BY_HANDLE_FILE_INFORMATION info, bool listAccess = true) {
        CheckSegment(name);
        IntPtr nameBuf = Marshal.StringToHGlobalUni(name);
        IntPtr usBuf = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
        try {
            var us = new UNICODE_STRING {
                Length = (ushort)(name.Length * 2),
                MaximumLength = (ushort)(name.Length * 2 + 2),
                Buffer = nameBuf
            };
            Marshal.StructureToPtr(us, usBuf, false);
            var oa = new OBJECT_ATTRIBUTES {
                Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES)),
                RootDirectory = parent,
                ObjectName = usBuf,
                Attributes = OBJ_CASE_INSENSITIVE,
                SecurityDescriptor = IntPtr.Zero,
                SecurityQualityOfService = IntPtr.Zero
            };
            IO_STATUS_BLOCK iosb;
            IntPtr handle;
            uint dirAccess = listAccess ? FILE_LIST_DIRECTORY : FILE_TRAVERSE;
            uint access = (dir ? dirAccess : FILE_READ_DATA) | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
            uint options = (dir ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE) | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT;
            int status = NtCreateFile(out handle, access, ref oa, out iosb, IntPtr.Zero, 0, FILE_SHARE_ALL, FILE_OPEN, options, IntPtr.Zero, 0);
            if (status < 0) throw new IOException("NtCreateFile failed");
            if (!GetFileInformationByHandle(handle, out info) || (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
                CloseHandle(handle);
                throw new IOException("Reparse point rejected");
            }
            bool isDir = (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            if (dir != isDir || (!dir && GetFileType(handle) != FILE_TYPE_DISK)) {
                CloseHandle(handle);
                throw new IOException("Unexpected file type");
            }
            return handle;
        } finally {
            Marshal.FreeHGlobal(usBuf);
            Marshal.FreeHGlobal(nameBuf);
        }
    }

    static byte[] ReadHandleBytes(IntPtr handle, int maxBytes) {
        using (var fs = new FileStream(new SafeFileHandle(handle, true), FileAccess.Read)) {
            using (var ms = new MemoryStream()) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = fs.Read(buf, 0, Math.Min(buf.Length, maxBytes - (int)ms.Length + 1))) > 0) {
                    ms.Write(buf, 0, n);
                    if (ms.Length > maxBytes) throw new IOException("File too large");
                }
                return ms.ToArray();
            }
        }
    }

    static List<string> ListNames(IntPtr dirHandle) {
        var names = new List<string>();
        const int bufSize = 65536;
        IntPtr buf = Marshal.AllocHGlobal(bufSize);
        try {
            bool restart = true;
            while (true) {
                IO_STATUS_BLOCK iosb;
                int status = NtQueryDirectoryFile(dirHandle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out iosb, buf, bufSize, 1, false, IntPtr.Zero, restart);
                restart = false;
                if (status == STATUS_NO_MORE_FILES) break;
                if (status < 0 || iosb.Information.ToInt64() == 0) break;
                int offset = 0;
                while (true) {
                    int next = Marshal.ReadInt32(buf, offset);
                    int nameLen = Marshal.ReadInt32(buf, offset + 60);
                    string name = Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + offset + 64), nameLen / 2);
                    if (name != "." && name != "..") names.Add(name);
                    if (next == 0) break;
                    offset += next;
                }
            }
        } finally {
            Marshal.FreeHGlobal(buf);
        }
        names.Sort(StringComparer.Ordinal);
        return names;
    }

    public static void Open(string rootPath) {
        string rootId;
        IntPtr root = OpenRoot(rootPath, null, out rootId);
        CloseHandle(root);
        byte[] bytes = Encoding.ASCII.GetBytes(rootId);
        using (var stdout = Console.OpenStandardOutput()) {
            stdout.Write(bytes, 0, bytes.Length);
        }
    }

    public static void Read(string rootPath, string expectedRootId, string relPath, int maxBytes) {
        if (string.IsNullOrEmpty(expectedRootId)) throw new IOException("Missing root identity");
        string[] parts = relPath.Split('/');
        if (parts.Length == 0) throw new IOException("Empty path");
        string actualRootId;
        IntPtr cur = OpenRoot(rootPath, expectedRootId, out actualRootId);
        try {
            BY_HANDLE_FILE_INFORMATION info;
            for (int i = 0; i < parts.Length - 1; i++) {
                IntPtr next = OpenChild(cur, parts[i], true, out info);
                CloseHandle(cur);
                cur = next;
            }
            IntPtr leaf = OpenChild(cur, parts[parts.Length - 1], false, out info);
            byte[] data = ReadHandleBytes(leaf, maxBytes);
            using (var stdout = Console.OpenStandardOutput()) {
                stdout.Write(data, 0, data.Length);
            }
        } finally {
            CloseHandle(cur);
        }
    }

    public static void Discover(string rootPath, string expectedRootId, int maxBytes, int maxFiles) {
        if (string.IsNullOrEmpty(expectedRootId)) throw new IOException("Missing root identity");
        var visited = new HashSet<string>();
        int emitted = 0;
        string actualRootId;
        IntPtr root = OpenRoot(rootPath, expectedRootId, out actualRootId);
        try {
            using (var stdout = Console.OpenStandardOutput()) {
                Action<string, byte[]> emit = (rel, data) => {
                    if (emitted >= maxFiles) return;
                    byte[] header = Encoding.UTF8.GetBytes(rel + "\\0" + data.Length.ToString() + "\\0");
                    stdout.Write(header, 0, header.Length);
                    stdout.Write(data, 0, data.Length);
                    emitted++;
                };
                Action<IntPtr, string, bool, int> walk = null;
                walk = (dirHandle, prefix, isRoot, depth) => {
                    if (depth > 16 || emitted >= maxFiles) return;
                    BY_HANDLE_FILE_INFORMATION dinfo;
                    if (!GetFileInformationByHandle(dirHandle, out dinfo)) return;
                    string key = FormatFileId(dinfo) + ":" + isRoot;
                    if (!visited.Add(key)) return;
                    var names = ListNames(dirHandle);
                    if (names.Contains("SKILL.md")) {
                        try {
                            BY_HANDLE_FILE_INFORMATION finfo;
                            IntPtr fh = OpenChild(dirHandle, "SKILL.md", false, out finfo);
                            emit(prefix + "/SKILL.md", ReadHandleBytes(fh, maxBytes));
                            return;
                        } catch {}
                    }
                    foreach (string name in names) {
                        if (emitted >= maxFiles) return;
                        if (name.StartsWith(".") || name == "node_modules") continue;
                        if (isRoot && name.EndsWith(".md", StringComparison.Ordinal)) {
                            try {
                                BY_HANDLE_FILE_INFORMATION finfo;
                                IntPtr fh = OpenChild(dirHandle, name, false, out finfo);
                                emit(prefix + "/" + name, ReadHandleBytes(fh, maxBytes));
                                continue;
                            } catch {}
                        }
                        IntPtr sub = IntPtr.Zero;
                        try {
                            BY_HANDLE_FILE_INFORMATION sinfo;
                            sub = OpenChild(dirHandle, name, true, out sinfo);
                            walk(sub, prefix + "/" + name, false, depth + 1);
                        } catch {} finally {
                            if (sub != IntPtr.Zero) CloseHandle(sub);
                        }
                    }
                };
                foreach (string source in new[] { ".pi", ".agents", ".claude" }) {
                    if (emitted >= maxFiles) break;
                    IntPtr dot = IntPtr.Zero;
                    IntPtr skills = IntPtr.Zero;
                    try {
                        BY_HANDLE_FILE_INFORMATION info;
                        dot = OpenChild(root, source, true, out info);
                        skills = OpenChild(dot, "skills", true, out info);
                        walk(skills, source + "/skills", true, 0);
                    } catch {} finally {
                        if (skills != IntPtr.Zero) CloseHandle(skills);
                        if (dot != IntPtr.Zero) CloseHandle(dot);
                    }
                }
            }
        } finally {
            CloseHandle(root);
        }
    }
}
'@
if ($env:MARISA_WS_MODE -eq 'open') {
    [MarisaContainedFs]::Open($env:MARISA_WS_ROOT)
} elseif ($env:MARISA_WS_MODE -eq 'read') {
    [MarisaContainedFs]::Read($env:MARISA_WS_ROOT, $env:MARISA_WS_ROOT_ID, $env:MARISA_WS_REL, [int]$env:MARISA_WS_MAX_BYTES)
} elseif ($env:MARISA_WS_MODE -eq 'discover') {
    [MarisaContainedFs]::Discover($env:MARISA_WS_ROOT, $env:MARISA_WS_ROOT_ID, [int]$env:MARISA_WS_MAX_BYTES, [int]$env:MARISA_WS_MAX_FILES)
} else {
    exit 2
}
`;

function probePosixBackend(): CachedPosixBackend {
  if (cachedPosixBackend) return cachedPosixBackend;
  const pythonProbe = "import os,stat,sys; sys.exit(0 if (os.open in os.supports_dir_fd and os.listdir in os.supports_fd and all(hasattr(os,k) for k in ('O_NOFOLLOW','O_NONBLOCK','O_DIRECTORY'))) else 1)";
  const candidates: Array<{ kind: PosixContainmentBackend; executable: string; args: string[] }> = [
    { kind: "python3", executable: "python3", args: ["-EsS", "-c", pythonProbe] },
    { kind: "python3", executable: "/usr/bin/python3", args: ["-EsS", "-c", pythonProbe] },
    { kind: "perl", executable: "perl", args: ["-MFcntl=O_RDONLY,O_NOFOLLOW,O_NONBLOCK,O_DIRECTORY,:mode", "-e", "exit 0"] },
    { kind: "perl", executable: "/usr/bin/perl", args: ["-MFcntl=O_RDONLY,O_NOFOLLOW,O_NONBLOCK,O_DIRECTORY,:mode", "-e", "exit 0"] },
    { kind: "python", executable: "python", args: ["-EsS", "-c", pythonProbe] },
  ];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate.executable, candidate.args, {
        stdio: ["ignore", "ignore", "ignore"],
        timeout: HELPER_TIMEOUT_MS,
      });
      cachedPosixBackend = { kind: candidate.kind, executable: candidate.executable };
      return cachedPosixBackend;
    } catch {
      // Try next runtime.
    }
  }
  cachedPosixBackend = { kind: "none" };
  return cachedPosixBackend;
}

function runPosixHelper(
  rootFd: number,
  args: string[],
  forcedBackend?: PosixContainmentBackend,
): Buffer {
  let executable: string;
  let kind: PosixContainmentBackend;
  if (forcedBackend) {
    kind = forcedBackend;
    executable = forcedBackend;
  } else {
    const probed = probePosixBackend();
    if (probed.kind === "none") {
      throw new RpcError(-32602, "Contained workspace skill access requires Python 3 or Perl");
    }
    kind = probed.kind;
    executable = probed.executable;
  }
  const helperArgs = kind === "perl"
    ? ["-e", PERL_HELPER, "--", ...args]
    : ["-EsS", "-c", PYTHON_HELPER, ...args];
  return execFileSync(executable, helperArgs, {
    stdio: ["ignore", "pipe", "pipe", rootFd],
    maxBuffer: MAX_SKILL_BYTES * MAX_DISCOVERED_SKILLS + 1024 * 1024,
    timeout: HELPER_TIMEOUT_MS,
  });
}

export function verifyPosixRootFd(
  rootFd: number,
  canonicalRootPath: string,
  forcedBackend?: PosixContainmentBackend,
): void {
  runPosixHelper(rootFd, ["verify-root", canonicalRootPath], forcedBackend);
}

function runWindowsHelper(env: Record<string, string>): Buffer {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"], {
    input: WINDOWS_HELPER,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: MAX_SKILL_BYTES * MAX_DISCOVERED_SKILLS + 1024 * 1024,
    timeout: HELPER_TIMEOUT_MS * 2,
  });
}

function parseDiscoveredStream(buf: Buffer): Array<{ relPath: string; raw: string }> {
  const entries: Array<{ relPath: string; raw: string }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const firstNul = buf.indexOf(0, offset);
    if (firstNul === -1) break;
    const relPath = buf.subarray(offset, firstNul).toString("utf-8");
    const secondNul = buf.indexOf(0, firstNul + 1);
    if (secondNul === -1) break;
    const byteLen = Number.parseInt(buf.subarray(firstNul + 1, secondNul).toString("ascii"), 10);
    if (!Number.isFinite(byteLen) || byteLen < 0 || secondNul + 1 + byteLen > buf.length) break;
    const raw = buf.subarray(secondNul + 1, secondNul + 1 + byteLen).toString("utf-8");
    entries.push({ relPath, raw });
    offset = secondNul + 1 + byteLen;
  }
  return entries;
}

function hasPotentialWorkspaceSkillSource(cwd: string): boolean {
  return WORKSPACE_SKILL_SOURCES.some(source => {
    try {
      lstatSync(join(cwd, source));
      return true;
    } catch {
      return false;
    }
  });
}

function parseWorkspaceSkill(cwd: string, relPath: string, raw: string): DiscoveredWorkspaceSkill | null {
  let parts: string[];
  try {
    parts = validateRelativeSkillPath(relPath);
  } catch {
    return null;
  }
  const filePath = join(cwd, ...parts);
  const baseDir = dirname(filePath);
  let frontmatter: Record<string, unknown>;
  try {
    ({ frontmatter } = parseFrontmatter<Record<string, unknown>>(raw));
  } catch {
    return null;
  }
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!description) return null;
  const frontmatterName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : undefined;
  if (Object.hasOwn(frontmatter, "name") && !frontmatterName) return null;
  const fallbackName = basename(filePath) === "SKILL.md" ? basename(baseDir) : basename(filePath, ".md");
  const name = frontmatterName || fallbackName;
  const skill: Skill = {
    name,
    description,
    filePath,
    baseDir,
    sourceInfo: {
      path: filePath,
      source: "local",
      scope: "project",
      origin: "top-level",
      baseDir,
    },
    disableModelInvocation: frontmatter["disable-model-invocation"] === true,
  };
  return {
    skill,
    ref: { name, relPath, filePath, baseDir },
  };
}

export function discoverWorkspaceSkills(
  handle: WorkspaceSkillHandle,
  options?: { posixBackend?: PosixContainmentBackend },
): DiscoveredWorkspaceSkill[] {
  if (!hasPotentialWorkspaceSkillSource(handle.realCwd)) return [];
  let output: Buffer;
  try {
    if (process.platform === "win32") {
      if (!handle.windowsRootId) return [];
      output = runWindowsHelper({
        MARISA_WS_MODE: "discover",
        MARISA_WS_ROOT: handle.realCwd,
        MARISA_WS_ROOT_ID: handle.windowsRootId,
        MARISA_WS_MAX_BYTES: String(MAX_SKILL_BYTES),
        MARISA_WS_MAX_FILES: String(MAX_DISCOVERED_SKILLS),
      });
    } else {
      if (handle.rootFd === undefined) return [];
      output = runPosixHelper(
        handle.rootFd,
        ["discover", String(MAX_SKILL_BYTES), String(MAX_DISCOVERED_SKILLS)],
        options?.posixBackend,
      );
    }
  } catch {
    return [];
  }
  const discovered: DiscoveredWorkspaceSkill[] = [];
  const seenNames = new Set<string>();
  for (const entry of parseDiscoveredStream(output)) {
    const parsed = parseWorkspaceSkill(handle.cwd, entry.relPath, entry.raw);
    if (!parsed || seenNames.has(parsed.skill.name)) continue;
    seenNames.add(parsed.skill.name);
    discovered.push(parsed);
  }
  return discovered;
}

export function readContainedWorkspaceSkill(
  handle: WorkspaceSkillHandle,
  relPath: string,
  options?: { posixBackend?: PosixContainmentBackend },
): string {
  validateRelativeSkillPath(relPath);
  try {
    if (process.platform === "win32") {
      if (!handle.windowsRootId) {
        throw new RpcError(-32602, "Workspace skill path is outside the working directory");
      }
      return runWindowsHelper({
        MARISA_WS_MODE: "read",
        MARISA_WS_ROOT: handle.realCwd,
        MARISA_WS_ROOT_ID: handle.windowsRootId,
        MARISA_WS_REL: relPath,
        MARISA_WS_MAX_BYTES: String(MAX_SKILL_BYTES),
      }).toString("utf-8");
    }
    if (handle.rootFd === undefined) {
      throw new RpcError(-32602, "Workspace skill path is outside the working directory");
    }
    return runPosixHelper(
      handle.rootFd,
      ["read", relPath, String(MAX_SKILL_BYTES)],
      options?.posixBackend,
    ).toString("utf-8");
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw new RpcError(-32602, "Workspace skill path is outside the working directory");
  }
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function expandSkillPrompt(
  text: string,
  handle: WorkspaceSkillHandle | undefined,
  workspaceSkills: ReadonlyMap<string, WorkspaceSkillRef>,
  userSkills: ReadonlyMap<string, SessionSkillEntry>,
): string {
  if (!text.startsWith("/skill:")) return text;
  const spaceIndex = text.indexOf(" ");
  const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
  const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
  const skill = workspaceSkills.get(skillName) ?? userSkills.get(skillName);
  if (!skill) return text;
  const content = "body" in skill ? skill.body : stripFrontmatter(readContainedWorkspaceSkill(handle!, skill.relPath));
  const body = content.trim().replaceAll("</skill>", "<\\/skill>");
  const baseDir = skill.baseDir.replaceAll("</skill>", "<\\/skill>");
  const skillBlock = `<skill name="${escapeXmlAttr(skill.name)}" location="${escapeXmlAttr(skill.filePath)}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
  return args ? `${skillBlock}\n\n${args}` : skillBlock;
}
