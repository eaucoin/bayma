/**
 * Every pinned input of the toolchains bayma's payload carries, for the one platform it is built on
 * and for: the Linux of bayma's image. Changing a pin here is the whole change.
 */

/** An archive that is what it was when it was pinned, or is refused. */
export type PinnedArchive = {
  readonly url: string;
  readonly sha256: string;
  /** Its exact size, for one larger than downloads are bounded to. */
  readonly bytes?: number;
};

/** The platform the payload is built on and for. */
export const PLATFORM = "linux-x64";

/** The Rust target triple the toolchain and the host are built for. */
const RUST_TARGET = "x86_64-unknown-linux-gnu";

/**
 * The oldest glibc the payload's native hosts may ask for, so that no build machine's glibc says on
 * which machines bayma runs.
 */
export const GLIBC_FLOOR = "2.35";

const BUN_VERSION = "1.5.0";
/** The Bun sessions run in, as npm has it: not whichever Bun builds the payload. */
export const BUN = {
  version: BUN_VERSION,
  url: `https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-${BUN_VERSION}.tgz`,
  sha256: "ad27ca7de655a39872dbc6827bb41cd1bdc321eeeacb6d84861d28908784f7b6",
} as const;

export const PYTHON = {
  version: "3.12.13",
  url: "https://github.com/astral-sh/python-build-standalone/releases/download/20260805/cpython-3.12.13%2B20260805-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz",
  sha256: "f04a55ae95e8bd352cdff8da11c344fe609ec84795d106fa91b6620366d786fe",
} as const;

const DOTNET_SDK_VERSION = "10.0.401";
export const DOTNET = {
  sdkVersion: DOTNET_SDK_VERSION,
  scriptVersion: "2.0.1",
  url: `https://builds.dotnet.microsoft.com/dotnet/Sdk/${DOTNET_SDK_VERSION}/dotnet-sdk-${DOTNET_SDK_VERSION}-linux-x64.tar.gz`,
  sha256: "137268c8ad939c064ff1ee2a6fdf0899d8725377114ea012fbd1ad5fa2550418",
} as const;

const RUST_VERSION = "1.97.1";
const RUST_DIST = "https://static.rust-lang.org/dist/2026-07-16";
const rustComponent = (role: string, sha256: string): PinnedArchive => ({
  url: `${RUST_DIST}/${role}-${RUST_VERSION}-${RUST_TARGET}.tar.xz`,
  sha256,
});
export const RUST = {
  version: RUST_VERSION,
  distDate: "2026-07-16",
  target: RUST_TARGET,
  evcxrVersion: "0.21.1",
  /** The signed manifest every component's digest below was taken from. */
  channelManifest: {
    url: `${RUST_DIST}/channel-rust-${RUST_VERSION}.toml`,
    sha256: "03569b1886ceb5c05276b50c8431ab111de944cd6140fe1fa7d821dd8e0f29cf",
  },
  components: {
    cargo: rustComponent(
      "cargo",
      "e1be5f5ff7f7f80ca506fb65770b759edbdc6d303781ed71c5de8ec8a8394779",
    ),
    rustc: rustComponent(
      "rustc",
      "9819d0a32d56bd339585319c80260e332779f5541fd66838ab7e016d6c814819",
    ),
    "rust-std": rustComponent(
      "rust-std",
      "1c1e704ae80126b7de34f72ea2825f7fd01736dec20732faed47374b95282fba",
    ),
  },
} as const;

/** The uv that builds the toolbelt's Python environment from its lockfile. */
const UV_VERSION = "0.12.9";
export const UV = {
  version: UV_VERSION,
  url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz`,
  sha256: "ec7a99cd05e0cd7f80243f135ce1361c76835cb0ee60055d14d20eba8eba1460",
} as const;

/**
 * The zig that compiles and links what must keep to the glibc floor: the Rust host, and the Go host
 * and the plugins its cells build.
 */
const ZIG_VERSION = "0.16.0";
export const ZIG = {
  version: ZIG_VERSION,
  /** What it compiles for: this platform, at its glibc floor. */
  target: `${RUST_TARGET.replace("unknown-", "")}.${GLIBC_FLOOR}`,
  url: `https://ziglang.org/download/${ZIG_VERSION}/zig-x86_64-linux-${ZIG_VERSION}.tar.xz`,
  sha256: "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
} as const;

const LEAN_VERSION = "4.34.0";
export const LEAN = {
  version: LEAN_VERSION,
  url: `https://github.com/leanprover/lean4/releases/download/v${LEAN_VERSION}/lean-${LEAN_VERSION}-linux.tar.zst`,
  sha256: "caaa98356098c85dc0fcbbd28e1ec66f39eb6551829972b752ff20e1286b646b",
  bytes: 580_367_391,
} as const;

/**
 * Go 1.27 breaks a session that type-checks in more than one cell: once a plugin's code has run
 * go/types with an importer, a later plugin carrying the same packages leaves two copies of go/ast's
 * types, and go/parser's own type switches stop matching. 1.26 has no such fault.
 */
const GO_VERSION = "1.26.8";
export const GO = {
  version: GO_VERSION,
  url: `https://dl.google.com/go/go${GO_VERSION}.linux-amd64.tar.gz`,
  sha256: "d0f743b33e8d8945e6b1f432edd15785c70507121d6e2a723b21285eddf8b57b",
} as const;

const LLVM_VERSION = "23.1.2";
const ZSTD_VERSION = "1.5.7";
const LLVM_RELEASE = `https://github.com/llvm/llvm-project/releases/download/llvmorg-${LLVM_VERSION}`;

/** The licence texts of the LLVM release's parts the payload ships, by part. */
const LLVM_LICENSES = {
  llvm: "8d85c1057d742e597985c7d4e6320b015a9139385cff4cbae06ffc0ebe89afee",
  clang: "ebcd9bbf783a73d05c53ba4d586b8d5813dcdf3bbec50265860ccc885e606f47",
  libcxx: "539dd7aed86e8a4f12cbdd0e6c50c189c7d74847e4fecc64ce2c6ee3a01da38b",
  libcxxabi: "e2b35be49f7284a45b7baca8fc7b3ab7440e7902392b2528a457816b5bb2a15c",
  libunwind: "b5efebcaca80879234098e52d1725e6d9eb8fb96a19fce625d39184b705f7b6d",
} as const;

/** A dated, immutable snapshot of the Ubuntu archive. */
const ubuntuPackage = (path: string, sha256: string): PinnedArchive => ({
  url: `https://snapshot.ubuntu.com/ubuntu/20260915T000000Z/pool/${path}`,
  sha256,
});

/** What the C and C++ runtimes are built from. */
export const CLANG = {
  llvmVersion: LLVM_VERSION,
  /**
   * The LLVM release: Clang's incremental Interpreter as static libraries, the clang that compiles
   * the host against them, Clang's resource headers, and libc++.
   */
  llvm: {
    url: `${LLVM_RELEASE}/LLVM-${LLVM_VERSION}-Linux-X64.tar.zst`,
    sha256: "6382de1c1a210ce5a5cc49d18bc8444d137742e7cbf9b19f4ae602bb1ab52534",
    bytes: 1_183_587_483,
  },
  /**
   * The release's source, for libclang's: the host builds it in from there, as the release ships
   * libclang only as a library of its own.
   */
  llvmSource: {
    url: `${LLVM_RELEASE}/llvm-project-${LLVM_VERSION}.src.tar.xz`,
    sha256: "c98bbef08a2b4c2613cd50e9aa9ae7b69b1fe6c16b2c40373bc0ab6116fdf78a",
  },
  licenses: Object.entries(LLVM_LICENSES).map(
    ([project, sha256]): PinnedArchive & { readonly project: string } => ({
      project,
      url: `https://raw.githubusercontent.com/llvm/llvm-project/llvmorg-${LLVM_VERSION}/${project}/LICENSE.TXT`,
      sha256,
    }),
  ),
  zstdVersion: ZSTD_VERSION,
  /**
   * zstd, built from source into the host: LLVM's libraries compress with it, and the build machine
   * is not relied on for it.
   */
  zstd: {
    url: `https://github.com/facebook/zstd/releases/download/v${ZSTD_VERSION}/zstd-${ZSTD_VERSION}.tar.gz`,
    sha256: "eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3",
  },
  /**
   * Ubuntu 22.04's packages, at the glibc floor, so that neither the host nor its cells depend on
   * the machine.
   */
  sysroot: {
    /**
     * What cells compile against and load: glibc's and Linux's C headers, libstdc++'s headers, and
     * libatomic, which libc++ needs, with their copyrights.
     */
    cells: [
      ubuntuPackage(
        "main/g/glibc/libc6-dev_2.35-0ubuntu3.15_amd64.deb",
        "ce51ae233a9f800a040de2d0cd5983ef86f558c623b342c80942301d7f453f48",
      ),
      ubuntuPackage(
        "main/l/linux/linux-libc-dev_5.15.0-191.201_amd64.deb",
        "716aff7595cee9b427f23228e40829df437a415055e3e9867a76c2d59f3f1b75",
      ),
      ubuntuPackage(
        "main/g/gcc-12/libatomic1_12.3.0-1ubuntu1~22.04.3_amd64.deb",
        "56573c81b5dd84817882400cfea49fe671f5e6cfdd0f88b5d3a894c08b150462",
      ),
      // The copyright libatomic and libstdc++ share with the rest of
      // GCC 12.
      ubuntuPackage(
        "main/g/gcc-12/gcc-12-base_12.3.0-1ubuntu1~22.04.3_amd64.deb",
        "7f9253b7e0976f0526fc21346c73ee006e185a7b2f2f865048ea78a2af55bc8d",
      ),
      // libstdc++'s headers, and the crtbegin.o by which Clang finds them.
      ubuntuPackage(
        "universe/g/gcc-12/libstdc++-12-dev_12.3.0-1ubuntu1~22.04.3_amd64.deb",
        "250f538cb3a5dfbbb767e16cb3d840a2b113de1582bec155ea97600740a6ed1e",
      ),
      ubuntuPackage(
        "main/g/gcc-12/libgcc-12-dev_12.3.0-1ubuntu1~22.04.3_amd64.deb",
        "a9933d9949219f3a0598bf48390091f45c03c036fe736de38f33b7c60eddca0e",
      ),
    ],
    /**
     * What the host is built against besides: glibc, GCC 12's runtime, which is the LLVM release's
     * own, and zlib.
     */
    build: [
      ubuntuPackage(
        "main/g/glibc/libc6_2.35-0ubuntu3.15_amd64.deb",
        "79e35256227e16a607c154cdeb8d76ff12d20e31de286ea7fd9ad3b96fe0452d",
      ),
      ubuntuPackage(
        "main/g/gcc-12/libgcc-s1_12.3.0-1ubuntu1~22.04.3_amd64.deb",
        "d383e642d83263147f7b4b69fb92cf1036e5246c6be3accf10b77f986684589a",
      ),
      ubuntuPackage(
        "main/z/zlib/zlib1g-dev_1.2.11.dfsg-2ubuntu9.2_amd64.deb",
        "679f94589586a433c31fa9f705a6fd2e3bfa2407542ba06227ce14f821647764",
      ),
    ],
  },
  glibcFloor: GLIBC_FLOOR,
} as const;
