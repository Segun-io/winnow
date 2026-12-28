import { BTBN_CHECKOUTS, BTBN_SKIPPED } from './btbn.ts'

// The source code of the GPL and LGPL parts of the packaged app, which a release has to come with. cli.ts collects it.
// When one of those parts changes, sources.test.ts fails until this and the notices are brought up to date.

/** A file that is downloaded and has to be exactly the recorded one. */
export interface Archive {
  file: string
  url: string
  sha256: string
  /** It has a Cargo.lock. The Rust packages listed there are built into the result, so they are collected too. */
  crates?: true
  /** The commit that the build scripts pin instead, whose files these are. */
  commit?: string
  /** Files that have to be in it, for an archive that somebody else put together. */
  contains?: string[]
}

/** What is in a Git repository at a commit. The commit is the checksum. */
export interface Checkout {
  /** The archive that is made of it. */
  file: string
  git: string
  commit: string
  /** What the build scripts call the commit, if they don't pin it themselves. */
  tag?: string
  crates?: true
  /** Other repositories that belong in it, by their path. Each has to be a submodule or be pinned in a file. */
  nested?: Record<string, { git: string; commit: string; pinnedIn?: string }>
  /** Submodules that nothing in the build comes from. Any other that isn't in `nested` is an error. */
  unused?: string[]
}

/** A folder of a Subversion server at one revision. */
export interface Listing {
  file: string
  url: string
  /** Also in the URL. */
  revision: string
  /** Of what `sha256sum` prints for all files in it, sorted by path. */
  sha256: string
}

export interface SourceSet {
  /** The versions or downloads that this is the source of. */
  of: string[]
  /** Goes with the sources, as README.txt. */
  readme: string
  archives: Archive[]
  checkouts: Checkout[]
  listings?: Listing[]
  /** Build scripts of BtbN, in one of the archives. Whatever they pin has to be collected, or be in `skipped`. */
  btbn?: { scripts: string; skipped: Record<string, string> }
}

const BTBN_SCRIPTS = 'FFmpeg-Builds-c749f2e653.tar.gz'

/** By the name that the archive in the release gets, after `winnow-source-`. */
export const SOURCES: Record<string, SourceSet> = {
  /*
   * Built by build.sh of the build script below, at the commit that set ffmpeg to 9.1, two hours before the build. Its
   * version/ folder has the versions that the build's versions.txt lists. x264 is the exception: the script takes whatever
   * is on its master branch, which didn't change between 2025-09-10 and the build. nasm, cmake, ninja and pkg-config are
   * only tools of the build, so they aren't here.
   */
  'ffmpeg-macos-arm64': {
    of: ['https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip'],
    readme: `Source code of the ffmpeg that Winnow for macOS ships:
https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip

build-script-*.tar.gz has the scripts that built it. build.sh downloads each library by the version in version/, from
the addresses in script/. The archives here are those downloads. For x264 it takes the newest version: use the one here.
crates/ has the Rust packages that rav1e is built with, from its Cargo.lock.
`,
    archives: [
      {
        file: 'ffmpeg-9.1.tar.bz2',
        url: 'https://ffmpeg.org/releases/ffmpeg-9.1.tar.bz2',
        sha256: '1ba978f21a9cdf3506a98afb6b410f62c42a7225b08952ff437204156dfe7bef',
      },
      {
        file: 'libaom-3.15.3.tar.gz',
        url: 'https://storage.googleapis.com/aom-releases/libaom-3.15.3.tar.gz',
        sha256: '12c01dc731ed7b5a999e28120b45bf58a002ba3435a4ba2cfbc1e084a27c9c04',
      },
      {
        file: 'fontconfig-2.17.1.tar.xz',
        url: 'https://gitlab.freedesktop.org/api/v4/projects/890/packages/generic/fontconfig/2.17.1/fontconfig-2.17.1.tar.xz',
        sha256: '9f5cae93f4fffc1fbc05ae99cdfc708cd60dfd6612ffc0512827025c026fa541',
      },
      {
        file: 'freetype-2.13.0.tar.gz',
        url: 'https://download.savannah.gnu.org/releases/freetype/freetype-2.13.0.tar.gz',
        sha256: 'a7aca0e532a276ea8d85bd31149f0a74c33d19c8d287116ef8f5f8357b4f1f80',
      },
      {
        file: 'fribidi-1.0.18.tar.xz',
        url: 'https://github.com/fribidi/fribidi/releases/download/v1.0.18/fribidi-1.0.18.tar.xz',
        sha256: '1de5e8073d035388b71d0b2d452b1da1f8caeea8a7702997b401fe1b6250727f',
      },
      {
        file: 'harfbuzz-14.4.0.tar.xz',
        url: 'https://github.com/harfbuzz/harfbuzz/releases/download/14.4.0/harfbuzz-14.4.0.tar.xz',
        sha256: '2357ed966c6ced7bfa720b0640c0231065af01158fbea215093ffa15aed44371',
      },
      {
        file: 'lame-4.0.tar.gz',
        url: 'https://unlimited.dl.sourceforge.net/project/lame/lame/4.0/lame-4.0.tar.gz',
        sha256: '3df5124d5ad3a98312ffd7ba6a9b36230e4f8a3e66d3ce0f425e336c32d216eb',
      },
      {
        file: 'libass-0.17.5.tar.gz',
        url: 'https://github.com/libass/libass/releases/download/0.17.5/libass-0.17.5.tar.gz',
        sha256: 'caab4b993dd7be6187c55623b789ed75dddefea6e65938af134637c732fe094a',
      },
      {
        file: 'libbluray-1.5.0.tar.xz',
        url: 'https://download.videolan.org/pub/videolan/libbluray/1.5.0/libbluray-1.5.0.tar.xz',
        sha256: 'f676408e91a5d321abf8b8d4dfdae36205c297dab5c54c3ec519639025f474a2',
      },
      {
        file: 'libklvanc-1.7.0.tar.gz',
        url: 'https://github.com/stoth68000/libklvanc/archive/refs/tags/vid.obe.1.7.0.tar.gz',
        sha256: 'a1c40c61eb34c98cd9023735b5769b7f43f4b34096149647c8bdf4de937e84c3',
      },
      {
        file: 'libogg-1.3.6.tar.gz',
        url: 'https://ftp.osuosl.org/pub/xiph/releases/ogg/libogg-1.3.6.tar.gz',
        sha256: '83e6704730683d004d20e21b8f7f55dcb3383cdf84c0daedf30bde175f774638',
      },
      {
        file: 'libtheora-1.2.0.tar.gz',
        url: 'http://downloads.xiph.org/releases/theora/libtheora-1.2.0.tar.gz',
        sha256: '279327339903b544c28a92aeada7d0dcfd0397b59c2f368cc698ac56f515906e',
      },
      {
        file: 'vmaf-3.2.1.tar.gz',
        url: 'https://github.com/Netflix/vmaf/archive/refs/tags/v3.2.1.tar.gz',
        sha256: '5df7386911bc15fd1ca783132528748d219768ae4fc5f8e0b61184f041648092',
      },
      {
        file: 'libvorbis-1.3.7.tar.gz',
        url: 'https://ftp.osuosl.org/pub/xiph/releases/vorbis/libvorbis-1.3.7.tar.gz',
        sha256: '0e982409a9c3fc82ee06e08205b1355e5c6aa4c36bca58146ef399621b0ce5ab',
      },
      {
        file: 'libwebp-1.6.0.tar.gz',
        url: 'https://github.com/webmproject/libwebp/archive/refs/tags/v1.6.0.tar.gz',
        sha256: '93a852c2b3efafee3723efd4636de855b46f9fe1efddd607e1f42f60fc8f2136',
      },
      {
        file: 'libxml2-2.15.4.tar.xz',
        url: 'https://download.gnome.org/sources/libxml2/2.15/libxml2-2.15.4.tar.xz',
        sha256: '98087fd181d9070724f3fbc65c7377db03038eb92bd882374daff44940138821',
      },
      {
        file: 'openh264-2.6.0.tar.gz',
        url: 'https://github.com/cisco/openh264/archive/v2.6.0.tar.gz',
        sha256: '558544ad358283a7ab2930d69a9ceddf913f4a51ee9bf1bfb9e377322af81a69',
      },
      {
        file: 'openjpeg-2.5.4.tar.gz',
        url: 'https://github.com/uclouvain/openjpeg/archive/refs/tags/v2.5.4.tar.gz',
        sha256: 'a695fbe19c0165f295a8531b1e4e855cd94d0875d2f88ec4b61080677e27188a',
      },
      {
        file: 'openssl-3.6.5.tar.gz',
        url: 'https://github.com/openssl/openssl/releases/download/openssl-3.6.5/openssl-3.6.5.tar.gz',
        sha256: 'a2157c2830efdec3788939b00c9b0638306d3f0bbb76dc4832ee503bb397df98',
      },
      {
        file: 'opus-1.6.1.tar.gz',
        url: 'https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz',
        sha256: '6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1',
      },
      {
        file: 'rav1e-0.8.1.tar.gz',
        url: 'https://github.com/xiph/rav1e/archive/refs/tags/v0.8.1.tar.gz',
        sha256: '06d1523955fb6ed9cf9992eace772121067cca7e8926988a1ee16492febbe01e',
        crates: true,
      },
      {
        file: 'SDL2-2.32.10.tar.gz',
        url: 'https://www.libsdl.org/release/SDL2-2.32.10.tar.gz',
        sha256: '5f5993c530f084535c65a6879e9b26ad441169b3e25d789d83287040a9ca5165',
      },
      {
        file: 'snappy-1.2.2.tar.gz',
        url: 'https://github.com/google/snappy/archive/refs/tags/1.2.2.tar.gz',
        sha256: '90f74bc1fbf78a6c56b3c4a082a05103b3a56bb17bca1a27e052ea11723292dc',
      },
      {
        file: 'srt-1.5.7.tar.gz',
        url: 'https://github.com/Haivision/srt/archive/refs/tags/v1.5.7.tar.gz',
        sha256: '017cd1e437ef2073a4dd10ddf7b55e86bc3d6ebac0393d13bd22f6a57055d32b',
      },
      {
        file: 'libvpx-1.17.0.tar.gz',
        url: 'https://github.com/webmproject/libvpx/archive/v1.17.0.tar.gz',
        sha256: '1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a',
      },
      {
        file: 'vvenc-1.14.0.tar.gz',
        url: 'https://github.com/fraunhoferhhi/vvenc/archive/refs/tags/v1.14.0.tar.gz',
        sha256: 'dd43d061d59dbc0d9b9ae5b99cb40672877dd811646228938f065798939ee174',
      },
      {
        file: 'zimg-3.0.6.tar.gz',
        url: 'https://github.com/sekrit-twc/zimg/archive/refs/tags/release-3.0.6.tar.gz',
        sha256: 'be89390f13a5c9b2388ce0f44a5e89364a20c1c57ce46d382b1fcc3967057577',
      },
      {
        file: 'zlib-1.3.2.tar.gz',
        url: 'https://www.zlib.net/fossils/zlib-1.3.2.tar.gz',
        sha256: 'bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16',
      },
      {
        file: 'zvbi-0.2.35.tar.bz2',
        url: 'https://sourceforge.net/projects/zapping/files/zvbi/0.2.35/zvbi-0.2.35.tar.bz2/download',
        sha256: 'fc883c34111a487c4a783f91b1b2bb5610d8d8e58dcba80c7ab31e67e4765318',
      },
    ],
    checkouts: [
      {
        file: 'build-script-78d7b7d.tar.gz',
        git: 'https://git.martin-riedl.de/ffmpeg/build-script',
        commit: '78d7b7d9ff77fe8442c727636c0386a8a23b6adf',
      },
      {
        file: 'dav1d-1.5.4.tar.gz',
        git: 'https://code.videolan.org/videolan/dav1d.git',
        commit: '54706fc6bc0cdecab7e9593974a4039cc038fca7',
      },
      {
        file: 'SVT-AV1-4.2.0.tar.gz',
        git: 'https://gitlab.com/AOMediaCodec/SVT-AV1.git',
        commit: '9292ec8e32bce26f781f277ec8739b53426c4300',
      },
      {
        file: 'x264-0480cb05fa.tar.gz',
        git: 'https://code.videolan.org/videolan/x264.git',
        commit: '0480cb05fa188d37ae87e8f4fd8f1aea3711f7ee',
      },
      {
        file: 'x265-4.2.tar.gz',
        git: 'https://bitbucket.org/multicoreware/x265_git.git',
        commit: 'e444744c03978c1fb4e037168967020cf2648427',
      },
    ],
  },

  /*
   * BtbN's build scripts name each library with a commit, or a tag in five places. btbn.ts has them all as commits, so
   * nothing of the scripts has to run to get the sources.
   */
  'ffmpeg-windows-x64': {
    of: [
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1.zip',
    ],
    readme: `Source code of the ffmpeg that Winnow for Windows ships:
https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1.zip

FFmpeg-Builds-*.tar.gz has the scripts that built it, run as "./makeimage.sh win64 lgpl-shared 9.1" and
"./build.sh win64 lgpl-shared 9.1", and the patches that they apply. FFmpeg-b19b76de55.tar.gz is ffmpeg itself.

libraries/ has what the scripts in scripts.d/ download, one archive for each repository, under the name of the script.
Submodules are in their places. These are separate, and the scripts say where they go: gnulib (into libiconv),
vulkan-headers (also into vulkan-loader), publicsuffix-list (into libpsl), proxy-libintl (into glib) and opus_data (into
opus). crates/ has the Rust packages of rav1e and librsvg, from their Cargo.lock.
`,
    archives: [
      {
        file: BTBN_SCRIPTS,
        url: 'https://github.com/BtbN/FFmpeg-Builds/archive/c749f2e6531ef8ff4b83c5babe7af739d5243aa6.tar.gz',
        sha256: 'ab069bc6e1e6929c1693620ce5c1d183994b3695ddfecb2709af214833486f17',
      },
      {
        file: 'FFmpeg-b19b76de55.tar.gz',
        url: 'https://github.com/FFmpeg/FFmpeg/archive/b19b76de55.tar.gz',
        sha256: 'aab7b57247ee1720666494eb857fe779e43ff41284c897ac08f9b64de5b0b3e5',
      },
      // The repository has 57 headers that are used, these, and is huge. They were compared with those at the commit.
      {
        file: 'libraries/amf-headers-1.5.3.tar.gz',
        url: 'https://github.com/GPUOpen-LibrariesAndSDKs/AMF/releases/download/v1.5.3/AMF-headers-v1.5.3.tar.gz',
        sha256: '0f521ad98041f8001147cded4a660127f18b1c27a801a5cd691bda1fa48381be',
        commit: '57ee0cfb0e1a08d9041f77435653794c1b012be0',
      },
      // The script of opus downloads this, and has the same checksum for it.
      {
        file: 'libraries/opus_data-a5177ec6fb7d.tar.gz',
        url: 'https://media.xiph.org/opus/models/opus_data-a5177ec6fb7d15058e99e57029746100121f68e4890b1467d4094aa336b6013e.tar.gz',
        sha256: 'a5177ec6fb7d15058e99e57029746100121f68e4890b1467d4094aa336b6013e',
      },
      {
        file: 'libraries/proxy-libintl-0.5.tar.gz',
        url: 'https://github.com/frida/proxy-libintl/archive/0.5.tar.gz',
        sha256: 'f7a1cbd7579baaf575c66f9d99fb6295e9b0684a28b095967cfda17857595303',
      },
    ],
    checkouts: BTBN_CHECKOUTS,
    listings: [
      {
        file: 'libraries/libmp3lame-r7153.tar.gz',
        url: 'https://svn.code.sf.net/p/lame/svn/!svn/bc/7153/trunk/lame/',
        revision: '7153',
        sha256: '40767fc3bbc7f0c34a32a59b75d69bcc0d31a9c642b9cca707799afbed2b6b08',
      },
    ],
    btbn: { scripts: BTBN_SCRIPTS, skipped: BTBN_SKIPPED },
  },

  // sharp's Windows package has a libvips from build-win64-mxe, and its macOS one from sharp-libvips itself. Both are built
  // from the same versions, with their own patches, which are in their archives (and in mxe) or listed here.
  libvips: {
    of: ['@img/sharp-libvips 1.3.5'],
    readme: `Source code of libvips and the libraries built into it, as sharp 0.35.6 ships it in Winnow.

macOS:   sharp-libvips-1.3.5.tar.gz has the build scripts. build/posix.sh applies the .patch files here.
Windows: build-win64-mxe-8.18.8.tar.gz has the build scripts and patches. They run in mxe, at the commit here.
crates/ has the Rust packages that librsvg is built with, from its Cargo.lock.
`,
    archives: [
      {
        file: 'libaom-3.15.3.tar.gz',
        url: 'https://storage.googleapis.com/aom-releases/libaom-3.15.3.tar.gz',
        sha256: '12c01dc731ed7b5a999e28120b45bf58a002ba3435a4ba2cfbc1e084a27c9c04',
      },
      {
        file: 'fribidi-1.0.18.tar.xz',
        url: 'https://github.com/fribidi/fribidi/releases/download/v1.0.18/fribidi-1.0.18.tar.xz',
        sha256: '1de5e8073d035388b71d0b2d452b1da1f8caeea8a7702997b401fe1b6250727f',
      },
      {
        file: 'libxml2-2.15.4.tar.xz',
        url: 'https://download.gnome.org/sources/libxml2/2.15/libxml2-2.15.4.tar.xz',
        sha256: '98087fd181d9070724f3fbc65c7377db03038eb92bd882374daff44940138821',
      },
      {
        file: 'sharp-libvips-1.3.5.tar.gz',
        url: 'https://github.com/lovell/sharp-libvips/archive/refs/tags/v1.3.5.tar.gz',
        sha256: 'f9e9ef57d817bf14c213cf8aabf6f892e338e9da561fc3a77fa3b12f72ecb625',
      },
      {
        file: 'build-win64-mxe-8.18.8.tar.gz',
        url: 'https://github.com/libvips/build-win64-mxe/archive/refs/tags/v8.18.8.tar.gz',
        sha256: '38db4a1e7d1b2b132100ab269dd4c9233ecdf075c71caddc0b8558527808995e',
      },
      {
        file: 'vips-8.18.8.tar.xz',
        url: 'https://github.com/libvips/libvips/releases/download/v8.18.8/vips-8.18.8.tar.xz',
        sha256: '7871fc98498d90879d866b7de46cb52209dc859de7662dd6f596e7b0ff95014b',
      },
      {
        file: 'mxe-ed10e008aa.tar.gz',
        url: 'https://github.com/kleisauke/mxe/archive/ed10e008aa5926ab4aa9fb1226aee9e889f1aa1f.tar.gz',
        sha256: '15c4e040a0250175f6dce9cd4213dcea789789eb60956e75a2ab5a88820182a8',
      },
      {
        file: 'libarchive-3.8.11.tar.xz',
        url: 'https://github.com/libarchive/libarchive/releases/download/v3.8.11/libarchive-3.8.11.tar.xz',
        sha256: 'a3dc0872b1b39da34dc18ef1b944f0f11ffd37425d70ae04be679279f1cf43d2',
      },
      {
        file: 'cairo-1.18.6.tar.xz',
        url: 'https://cairographics.org/releases/cairo-1.18.6.tar.xz',
        sha256: '1c767308174337a74694da0f3ec069c271452163a1ef4540964c50c301f157d4',
      },
      {
        file: 'cgif-0.5.4.tar.gz',
        url: 'https://github.com/dloebl/cgif/archive/v0.5.4.tar.gz',
        sha256: '83a70a15bc2da41f081a44ebc58ee48e2e1d524a6d3fdb4a24064afa08d5ad4d',
      },
      {
        file: 'libexif-0.6.26.tar.xz',
        url: 'https://github.com/libexif/libexif/releases/download/v0.6.26/libexif-0.6.26.tar.xz',
        sha256: '4a055ed6575e61ca46c3172be3c753cc16c9becd0f99ec71d58dd0e471476c0c',
      },
      {
        file: 'expat-2.11.0.tar.xz',
        url: 'https://github.com/libexpat/libexpat/releases/download/R_2_11_0/expat-2.11.0.tar.xz',
        sha256: '61e7614b602201c28a189dafee78f5bceaee192bbde46a930752ff09cf5542fa',
      },
      {
        file: 'libffi-3.8.2.tar.gz',
        url: 'https://github.com/libffi/libffi/releases/download/v3.8.2/libffi-3.8.2.tar.gz',
        sha256: 'a699fda2b090c4b46cb79cf60c4dacfce480eb05742c0de66acf3af174a47f92',
      },
      {
        file: 'freetype-2.15.0.tar.gz',
        url: 'https://github.com/freetype/freetype/archive/VER-2-15-0.tar.gz',
        sha256: '87c7f1f8699b91e89f773f7dcfa505b044e1dae67f62a55d4e29c3afdcac4fb8',
      },
      {
        file: 'glib-2.91.0.tar.xz',
        url: 'https://download.gnome.org/sources/glib/2.91/glib-2.91.0.tar.xz',
        sha256: 'f1bd54b70a58aabd408adf9bb48c5e9e2dfa7894c4c5be26ba508f088a704dcf',
      },
      {
        file: 'glib-without-gregex.patch',
        url: 'https://gist.github.com/kleisauke/284d685efa00908da99ea6afbaaf39ae/raw/bdad5489a61c217850631571caf57f5db6ea8b2c/glib-without-gregex.patch',
        sha256: 'b1f2930a11292e529de137c7eb723850e0cc0969b1a2b0358196389312acd272',
      },
      {
        file: 'harfbuzz-15.2.0.tar.gz',
        url: 'https://github.com/harfbuzz/harfbuzz/archive/15.2.0.tar.gz',
        sha256: '4e0a74d85b38a5ade5e4556e00d07fbfb9fa6b0ef24816949d46518fea89e2df',
      },
      {
        file: 'libheif-1.23.7.tar.gz',
        url: 'https://github.com/strukturag/libheif/releases/download/v1.23.7/libheif-1.23.7.tar.gz',
        sha256: 'f7483e818503ea6224c8863e4a56ac02c7089021a98472c811c12aa19faf2475',
      },
      {
        file: 'highway-1.4.0.tar.gz',
        url: 'https://github.com/google/highway/archive/1.4.0.tar.gz',
        sha256: 'e72241ac9524bb653ae52ced768b508045d4438726a303f10181a38f764a453c',
      },
      {
        file: 'libimagequant-2.4.1.tar.gz',
        url: 'https://github.com/lovell/libimagequant/archive/v2.4.1.tar.gz',
        sha256: 'c38461991a42bb8c9745cb6ea96a0da55cc7fb510b35fc18803276afa59e63aa',
      },
      {
        file: 'lcms2-2.20.tar.gz',
        url: 'https://github.com/mm2/Little-CMS/releases/download/lcms2.20/lcms2-2.20.tar.gz',
        sha256: '18ff5504fa9cc8a2b1f3591180d90ead16c8a2ea78e530523b46eab70e1ca6b9',
      },
      {
        file: 'mozjpeg-0826579.tar.gz',
        url: 'https://github.com/mozilla/mozjpeg/archive/0826579.tar.gz',
        sha256: 'b680167bd5d9afebdd576a12f8c49d2c9066a3b92ef96a2b2c5f7829b8600fe5',
      },
      {
        file: 'mozjpeg-f90668e0e4.patch',
        url: 'https://github.com/mozilla/mozjpeg/commit/f90668e0e4fb79c81e1f24a0ccc0e2090af761bf.patch',
        sha256: 'a65f87cadf3a6052e44d6314c906f6e2891352f82646b8a6f0b8fcf2c1891e7c',
      },
      {
        file: 'pango-1.58.2.tar.xz',
        url: 'https://download.gnome.org/sources/pango/1.58/pango-1.58.2.tar.xz',
        sha256: '342385b6ca3b7c73455d7c80a13b7dbe4489e00bc3bd4c5bd6ed4dce421e374a',
      },
      {
        file: 'pixman-0.46.4.tar.gz',
        url: 'https://cairographics.org/releases/pixman-0.46.4.tar.gz',
        sha256: 'd09c44ebc3bd5bee7021c79f922fe8fb2fb57f7320f55e97ff9914d2346a591c',
      },
      {
        file: 'libpng-1.6.59.tar.gz',
        url: 'https://github.com/pnggroup/libpng/archive/v1.6.59.tar.gz',
        sha256: '2540302a1844ad2b2b501977abecfa850f265f97b78f065a712ab4074a89f5b5',
      },
      {
        file: 'proxy-libintl-0.5.tar.gz',
        url: 'https://github.com/frida/proxy-libintl/archive/0.5.tar.gz',
        sha256: 'f7a1cbd7579baaf575c66f9d99fb6295e9b0684a28b095967cfda17857595303',
      },
      {
        file: 'librsvg-2.63.4.tar.xz',
        url: 'https://download.gnome.org/sources/librsvg/2.63/librsvg-2.63.4.tar.xz',
        sha256: '31f07d9350dad3f8964fd613c31309ac160fdef13dfac59df6fd082de78d6e8f',
        crates: true,
      },
      {
        file: 'libultrahdr-2.0.2.tar.gz',
        url: 'https://github.com/google/libultrahdr/archive/v2.0.2.tar.gz',
        sha256: 'aa8d193bb887c348c419780511dd03b374f4e07af8812b6d3f80c8537cf1ef2c',
      },
      {
        file: 'libultrahdr-7ffee24f28.patch',
        url: 'https://github.com/google/libultrahdr/commit/7ffee24f286b40109f73fb32c17d9d8775d6c90b.patch',
        sha256: '03b30a16e5fc48152ef14110e04c01f34ae9cc87c66de0f60e0c5bd7b3a21cf2',
      },
      {
        file: 'libvips-cpp-soversion.patch',
        url: 'https://gist.githubusercontent.com/lovell/313a6901e9db1bf285f2a1f1180499e4/raw/3988223c7dfa4d22745d9392034b0117abef1446/libvips-cpp-soversion.patch',
        sha256: '256b7d6f8c973bb53b20cff5171c7117d6b35d3aa4e72d22cb906f4fe1e2c890',
      },
      {
        file: 'libwebp-1.6.0.tar.gz',
        url: 'https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-1.6.0.tar.gz',
        sha256: 'e4ab7009bf0629fd11982d4c2aa83964cf244cffba7347ecd39019a9e38c4564',
      },
      {
        file: 'zlib-ng-2.3.3.tar.gz',
        url: 'https://github.com/zlib-ng/zlib-ng/archive/2.3.3.tar.gz',
        sha256: 'f9c65aa9c852eb8255b636fd9f07ce1c406f061ec19a2e7d508b318ca0c907d1',
      },
    ],
    checkouts: [
      {
        file: 'fontconfig-2.18.4.tar.gz',
        git: 'https://gitlab.freedesktop.org/fontconfig/fontconfig.git',
        commit: 'fbe1d59967aabb7b05e785c7a86704a1ece8fa6f',
      },
      {
        file: 'libtiff-4.7.2.tar.gz',
        git: 'https://gitlab.com/libtiff/libtiff.git',
        commit: 'd01a94be176f5f6a87f7ee1c0b32e65416aa2b4d',
      },
    ],
  },

  'libheif-js': {
    of: ['libheif-js 1.23.7'],
    readme: `Source code of libheif-js 1.23.7: libheif and libde265, compiled to WebAssembly.

libheif-emscripten-*.tar.gz builds libheif-*.tar.gz (its submodule) with libde265-1.0.15.tar.gz, as its workflow in
.github/workflows/emscripten.yml says. libheif-js-*.tar.gz packs the result (scripts/install.js).
`,
    archives: [
      {
        file: 'libheif-js-58e826020e.tar.gz',
        url: 'https://github.com/catdad-experiments/libheif-js/archive/58e826020e6d52021d9351427a4c037cbc554212.tar.gz',
        sha256: '861c50b222f0adc1bd7beb396a02a4fbfdd340100870d9a97050dc5619d3a347',
      },
      {
        file: 'libheif-emscripten-6feffc96ac.tar.gz',
        url: 'https://github.com/catdad-experiments/libheif-emscripten/archive/6feffc96aca757a4aa2c10a0770ae5b98667cb14.tar.gz',
        sha256: 'bae3f4e3980f58ac4cd12f10036b636fabd3445cc00c8344321dee655163b054',
      },
      {
        file: 'libheif-12a259a588.tar.gz',
        url: 'https://github.com/strukturag/libheif/archive/12a259a5882dd99d45ec5fc77e296a3b620d1e2e.tar.gz',
        sha256: 'e08529036ec998e6f27ab5c88a487f2ba3fb6a8eb9bb3b51b1d69563e0f9450c',
      },
      {
        file: 'libde265-1.0.15.tar.gz',
        url: 'https://github.com/strukturag/libde265/releases/download/v1.0.15/libde265-1.0.15.tar.gz',
        sha256: '00251986c29d34d3af7117ed05874950c875dd9292d016be29d3b3762666511d',
      },
    ],
    checkouts: [],
  },

  /*
   * Blink, the engine that shows web pages, has files under the LGPL, and so do ffmpeg and libusb in it. Chromium's own
   * archives don't exist for this version. This one comes from the script that makes them, and every file of Chromium's
   * repository that is in it is the same as at the tag 156.0.8078.159, apart from one page of a manual and a test.
   */
  electron: {
    of: ['electron 45.8.2'],
    readme: `Source code of Electron 45.8.2 and the parts of Chromium 156.0.8078.159 in it that are under the LGPL.

chromium-*.tar.xz is Chromium with its dependencies, without tests and what only iOS and Android need. Under the LGPL are:
  third_party/blink    files with the notice of the GNU Library or Lesser General Public License (from WebKit and KHTML)
  third_party/ffmpeg   built as ffmpeg.dll and libffmpeg.dylib
  third_party/libusb   built into Electron for macOS
electron-*.tar.gz has Electron's changes to them, in patches/, and says how to build it, in docs/development. The other
archives are what its DEPS file adds to Chromium. A build also downloads tools and compilers that aren't here.
`,
    archives: [
      {
        file: 'chromium-156.0.8078.159.tar.xz',
        url: 'https://github.com/chromium-linux-tarballs/chromium-tarballs/releases/download/156.0.8078.159/chromium-156.0.8078.159-linux.tar.xz',
        sha256: '848adec0c5b7a5477a418c584fb9b189fa7c7c94ae5732bbf1bb7136d16f6ce1',
        contains: [
          'chromium-156.0.8078.159/DEPS',
          'chromium-156.0.8078.159/third_party/blink/renderer/core/dom/node.cc',
          'chromium-156.0.8078.159/third_party/ffmpeg/libavcodec/avcodec.h',
          'chromium-156.0.8078.159/third_party/libusb/src/libusb/core.c',
          'chromium-156.0.8078.159/v8/src/api/api.cc',
        ],
      },
      {
        file: 'electron-45.8.2.tar.gz',
        url: 'https://github.com/electron/electron/archive/refs/tags/v45.8.2.tar.gz',
        sha256: '5006729563ddb05b667695801119c1bd5f8c460fc827c51e8f1ebc6eaddca5d3',
      },
    ],
    checkouts: [
      {
        file: 'chromium-ffmpeg-9db86ce5b5.tar.gz',
        git: 'https://chromium.googlesource.com/chromium/third_party/ffmpeg.git',
        commit: '9db86ce5b5b454dfc96c435f9f0723012980c37f',
      },
      {
        file: 'node-24.24.0.tar.gz',
        git: 'https://github.com/nodejs/node.git',
        commit: '5ce7963b998f5e944b6f18def1dbe23e7e2e164d',
        tag: 'v24.24.0',
      },
      {
        file: 'nan-675cefebca.tar.gz',
        git: 'https://github.com/nodejs/nan.git',
        commit: '675cefebca42410733da8a454c8d9391fcebfbc2',
      },
      {
        file: 'squirrel.mac-fffea30e4a.tar.gz',
        git: 'https://github.com/Squirrel/Squirrel.Mac.git',
        commit: 'fffea30e4a339a7f7d69a3391314b72548d209bd',
        // Electron's DEPS file puts Mantle, ReactiveObjC and Sparkle in vendor/ instead.
        unused: [
          'Carthage/Checkouts/Mantle',
          'Carthage/Checkouts/Nimble',
          'Carthage/Checkouts/Quick',
          'Carthage/Checkouts/ReactiveObjC',
          'Carthage/Checkouts/Sparkle',
          'Carthage/Checkouts/xcconfigs',
          'External/OHHTTPStubs',
        ],
      },
      {
        file: 'ReactiveObjC-74ab5baccc.tar.gz',
        git: 'https://github.com/ReactiveCocoa/ReactiveObjC.git',
        commit: '74ab5baccc6f7202c8ac69a8d1e152c29dc1ea76',
        unused: ['Carthage/Checkouts/Nimble', 'Carthage/Checkouts/Quick', 'Carthage/Checkouts/xcconfigs'],
      },
      {
        file: 'Mantle-2a8e2123a3.tar.gz',
        git: 'https://github.com/Mantle/Mantle.git',
        commit: '2a8e2123a3931038179ee06105c9e6ec336b12ea',
        unused: ['Carthage/Checkouts/Nimble', 'Carthage/Checkouts/Quick', 'Carthage/Checkouts/xcconfigs'],
      },
      {
        file: 'Sparkle-79bc9e8729.tar.gz',
        git: 'https://github.com/sparkle-project/Sparkle.git',
        commit: '79bc9e872948e47877e76f194cb0c8e0412b0b90',
      },
    ],
  },
}

/** Everything in a release but the checksums. The first two are the `artifactName` in electron-builder.yml. */
export function releaseFiles(version: string): string[] {
  const sources = Object.keys(SOURCES).map((name) => `winnow-source-${name}.tar`)
  return [`Winnow-${version}-arm64.dmg`, `Winnow-${version}-x64.msi`, ...sources]
}

/**
 * What the credits of Electron, LICENSES.chromium.html, have under the LGPL or GPL, and what that means for the app. The
 * credits are the same for macOS and Windows, and list parts for other systems too.
 */
export const CREDITED_AS_LGPL: Record<string, string> = {
  WebKit: 'source: third_party/blink',
  ffmpeg: 'source: third_party/ffmpeg',
  libusbx: 'source: third_party/libusb',
  'Braille Translation Library': 'only in ChromeOS',
  glibc: 'only on Linux',
  gtk: 'only on Linux',
  libbrlapi: 'only on Linux',
  libsecret: 'only on Linux',
  'plasma-wayland-protocols': 'only on Linux',
  'Speech Dispatcher': 'only on Linux',
  'v4l-utils': 'only on Linux',
  'hunspell dictionaries': 'downloaded, not in Electron',
  'hyphenation-patterns': 'downloaded, not in Electron',
  'ScreenAI Library': 'downloaded, not in Electron',
  'DirectX-Shader-Compiler': 'the GPL is for files of its build system',
  'ISimpleDOM COM interfaces for accessibility': 'also under the MPL',
  'Mozilla Personal Security Manager': 'also under the MPL',
  'Mozilla Windows Cert code': 'under the MPL, which only mentions it',
  url_parse: 'also under the MPL',
}

/** The parts in LICENSES.chromium.html whose license is, mentions or offers the LGPL. */
export function creditedAsLgpl(credits: string): string[] {
  const parts = [...credits.matchAll(/<span class="title">(.*?)<\/span>.*?<pre>(.*?)<\/pre>/gs)]
  if (parts.length === 0) throw new Error('Found nothing in the credits of Electron.')
  // The MPL mentions the LGPL, for combining the two.
  const isLgpl = (license: string) =>
    /(lesser|library)\s+general\s+public/i.test(license.replace(/Secondary License.{0,20}\s+means either the GNU.*?those\s+licenses/gs, ''))
  return parts.filter(([, , license]) => isLgpl(license!)).map(([, title]) => title!)
}
