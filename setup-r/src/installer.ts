interface IRRef {
  version: string;
}

interface IRVersion {
  version: string;
  url: string;
  rtools?: string;
  rtools_url?: string;
  type: string;
}

interface IRtoolsVersion {
  version: string;
  url: string;
  first: string;
  last: string;
}

interface IRRefURL {
  URL: string;
}

let tempDirectory = process.env["RUNNER_TEMP"] || "";

import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as tc from "@actions/tool-cache";
import * as io from "@actions/io";
import * as util from "util";
import * as path from "path";
import * as fs from "fs";
import * as semver from "semver";
import osInfo from "linux-os-info";

const IS_WINDOWS = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const IS_LINUX = process.platform === "linux";

const OS = !!process.env.SETUP_R_OS
  ? process.env.SETUP_R_OS
  : IS_WINDOWS
    ? "win"
    : IS_MAC
      ? "mac"
      : "linux";

function detect_arch(): string {
  var a = process.env.SETUP_R_ARCH;
  if (!!a) {
    return a;
  }
  a = process.arch;
  if (a == "x64") {
    return "x86_64";
  }
  if (a == "aarch64") {
    return "arm64";
  }
  return a;
}

const ARCH = detect_arch();

if (!tempDirectory) {
  let baseLocation: string;
  if (IS_WINDOWS) {
    // On windows use the USERPROFILE env variable
    baseLocation = process.env["USERPROFILE"] || "C:\\";
  } else {
    if (IS_MAC) {
      baseLocation = "/Users";
    } else {
      baseLocation = "/home";
    }
  }
  tempDirectory = path.join(baseLocation, "actions", "temp");
}

export async function getR(version: string) {
  const selected = await determineVersion(version);

  var ok = false;
  if (!!process.env.RUNNER_TOOL_CACHE) {
    let toolPath = tc.find("R", selected.version);
    if (toolPath) {
      ok = true;
      core.debug(`Tool found in cache ${toolPath}`);
    }
  }

  if (!ok) {
    try {
      await acquireR(selected);
    } catch (error) {
      core.debug(`${error}`);
      throw `Failed to get R ${version}: ${error}`;
    }
  }

  setREnvironmentVariables();
  setupRLibrary(selected);
  core.setOutput("installed-r-version", selected.version);
}

async function acquireR(version: IRVersion) {
  if (core.getInput("install-r") !== "true" && (!IS_WINDOWS || (core.getInput("rtools-version") === 'none'))) {
    return;
  }

  try {
    if (IS_WINDOWS) {
      await Promise.all([
        await acquireRWindows(version),
        await acquireRtools(version),
      ]);
    } else if (IS_MAC) {
      await core.group("Downloading Fortran compiler", async () => {
        await acquireFortranMacOS(version.version);
      });
      await core.group("Downloading macOS utils", async () => {
        await acquireUtilsMacOS();
      });
      await core.group("Downloading R", async () => {
        await acquireRMacOS(version);
      });
      if (core.getInput("remove-openmp-macos") === "true") {
        await core.group("Patching -fopenmp", async () => {
          await removeOpenmpFlags();
        });
      }
    } else {
      const linuxUtils = getUtilsInput("install-linux-utils");
      await acquireRUbuntu(version);
      await core.group("Installing Linux utils", async () => {
        await acquireUtilsLinux(linuxUtils);
      });
    }
  } catch (error) {
    core.debug(`${error}`);

    throw `Failed to get R ${version.version}: ${error}`;
  }

  // version.rtools_version is always truthy on Windows, but typescript
  // does not know that
  if (IS_WINDOWS && version.rtools) {
    try {
      await acquireGsWindows();
    } catch (error: any) {
      throw "Failed to get Ghostscript:\n" + error.toString();
    }
    let gspath =
      "c:\\program files\\gs\\" +
      fs.readdirSync("c:\\program files\\gs") +
      "\\bin";
    core.addPath(gspath);
  }
}

async function acquireFortranMacOS(version: string): Promise<string> {
  if (semver.gte(version, "4.7.0") && ARCH === "arm64") {
    return acquireFlangMacOS();
  } else if (semver.lt(version, "4.3.0")) {
    return acquireFortranMacOSOld();
  } else {
    return acquireFortranMacOSNew(version);
  }
}

async function acquireFlangMacOS(): Promise<string> {
  const downloadUrl = "https://mac.cran.dev/tools/flang-23.1.0-darwin23.tar.xz";
  let downloadPath: string;
  try {
    downloadPath = await tc.downloadTool(downloadUrl);
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to download flang: ${error}`;
  }

  try {
    await exec.exec("sudo", ["tar", "-xJf", downloadPath, "-C", "/"]);
    if (!process.env.SDKROOT) {
      const sdk = await exec.getExecOutput("xcrun", ["--show-sdk-path"]);
      core.exportVariable("SDKROOT", sdk.stdout.trim());
    }
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to install flang: ${error}`;
  }

  core.addPath("/opt/R/flang-23/bin");

  return "/";
}

async function acquireFortranMacOSNew(version: string): Promise<string> {
  let downloadUrl = semver.lt(version, "4.5.0") ?
	"https://github.com/r-hub/mac-tools/releases/download/tools/gfortran-12.2-universal.pkg" :
	"https://github.com/R-macos/gcc-14-branch/releases/download/gcc-14.2-darwin-r2.1/gfortran-14.2-universal.pkg";
  let fileName = path.basename(downloadUrl);
  let downloadPath: string | null = null;
  try {
    downloadPath = await tc.downloadTool(downloadUrl);
    await io.mv(downloadPath, path.join(tempDirectory, fileName));
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to download gfortran: ${error}`;
  }

  try {
    await exec.exec("sudo", [
      "installer",
      "-allowUntrusted",
      "-dumplog",
      "-pkg",
      path.join(tempDirectory, fileName),
      "-target",
      "/",
    ]);
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to install gfortran: ${error}`;
  }

  core.addPath("/opt/gfortran/bin");

  return "/";
}

async function acquireFortranMacOSOld(): Promise<string> {
  let gfortran: string = "gfortran-8.2-Mojave";
  let mntPath: string = path.join("/Volumes", gfortran);
  let fileName: string = `${gfortran}.dmg`;
  let downloadUrl: string = `https://github.com/r-hub/mac-tools/releases/download/tools/${fileName}`;
  let downloadPath: string | null = null;

  try {
    downloadPath = await tc.downloadTool(downloadUrl);
    await io.mv(downloadPath, path.join(tempDirectory, fileName));
  } catch (error) {
    core.debug(`${error}`);

    throw `Failed to download ${downloadUrl}: ${error}`;
  }

  try {
    await exec.exec("sudo", [
      "hdiutil",
      "attach",
      path.join(tempDirectory, fileName),
    ]);
  } catch (error) {
    core.debug(`${error}`);

    throw `Failed to mount ${fileName}: ${error}`;
  }

  try {
    await exec.exec("sudo", [
      "installer",
      "-allowUntrusted",
      "-dumplog",
      "-package",
      path.join(mntPath, gfortran, "gfortran.pkg"),
      "-target",
      "/",
    ]);
  } catch (error) {
    core.debug(`${error}`);

    throw `Failed to install gfortran: ${error}`;
  }

  // We do not detach the volume here, because it might lead to hangs

  core.addPath("/usr/local/gfortran/bin");
  // rename the gcov executable shipped with gfortran, as it conflits with the
  // normal gcov executable in llvm, and we cannot append paths to PATH
  // currently https://github.com/actions/toolkit/issues/270
  await exec.exec("sudo", [
    "mv",
    "/usr/local/gfortran/bin/gcov",
    "/usr/local/gfortran/bin/gcov-fortran",
  ]);

  return "/";
}

type UtilsInput = "auto" | "true" | "false";

// Returns the value of a utils input, lower cased, "auto" if it is empty.
// Throws if it is not "auto", "true" or "false".
function getUtilsInput(name: string): UtilsInput {
  const input = (core.getInput(name) || "auto").toLowerCase();
  if (input !== "auto" && input !== "true" && input !== "false") {
    throw `Invalid value for ${name}: '${input}', must be 'auto', 'true' or 'false'.`;
  }
  return input;
}

// Reports that the tools of a utils input could not be installed. Throws
// `message` if they are required, otherwise emits it as a warning.
function reportUtilsFailure(name: string, message: string, required: boolean) {
  if (required) {
    throw message;
  }
  core.warning(
    `${message}. Continuing without them. ` +
      `Set \`${name}: false\` to skip installing them.`,
  );
}

async function acquireUtilsMacOS() {
  // qpdf is needed by `--as-cran`
  // https://github.com/r-lib/actions/issues/948
  const input = getUtilsInput("install-macos-utils");
  if (input === "false") {
    core.info("Skipping macOS utils, `install-macos-utils` is false.");
    return;
  }
  if (process.arch !== "arm64") {
    // Homebrew does not build bottles for x86_64 macOS any more, so
    // `brew install` would compile these tools from source, which takes
    // very long and often fails. Use our own pre-built binaries instead.
    // https://github.com/r-lib/actions/issues/1129
    await acquireUtilsMacOSBinary(input === "true");
    return;
  }

  process.env.HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK = "true";
  try {
    await exec.exec("brew", ["unlink", "pkg-config@0.29.2"], { silent: true });
  } catch (error) {
    // ignore error, in case it is not pre-installed in the future
  }
  const pkgs = ["qpdf", "pkgconfig", "checkbashisms", "ghostscript"];
  try {
    await exec.exec("brew", ["install", ...pkgs]);
  } catch (error) {
    core.debug(`${error}`);
    const msg = `Failed to install macOS utils (${pkgs.join(", ")}) with Homebrew: ${error}`;
    reportUtilsFailure("install-macos-utils", msg, input === "true");
    // restore the pre-installed pkg-config, if any
    try {
      await exec.exec("brew", ["link", "pkg-config@0.29.2"], { silent: true });
    } catch (error) {
      // ignore
    }
  }
}

// Pre-built x86_64 binaries of qpdf, ghostscript and checkbashisms.
// Built by https://github.com/r-lib/actions-files/blob/main/macos-utils/build.sh
const MACOS_UTILS_URL =
  "https://github.com/r-lib/actions-files/releases/download/v2.0.0/macos-utils-x86_64.tar.gz";
const MACOS_UTILS_DIR = "/opt/r-lib/macos-utils";

async function acquireUtilsMacOSBinary(required: boolean) {
  try {
    const dlpath = await tc.downloadTool(MACOS_UTILS_URL);
    await exec.exec("sudo", ["mkdir", "-p", MACOS_UTILS_DIR]);
    await exec.exec("sudo", ["tar", "xzf", dlpath, "-C", MACOS_UTILS_DIR]);
    core.addPath(path.join(MACOS_UTILS_DIR, "bin"));
  } catch (error) {
    core.debug(`${error}`);
    const msg = `Failed to install macOS utils (qpdf, ghostscript, checkbashisms) from ${MACOS_UTILS_URL}: ${error}`;
    reportUtilsFailure("install-macos-utils", msg, required);
  }
}

async function removeOpenmpFlags() {
  try {
    await exec.exec("sed", [
      "-i",
      ".bak",
      "-e",
      "s/-fopenmp//g",
      "/Library/Frameworks/R.framework/Resources/etc/Makeconf",
    ]);
  } catch (error) {
    core.debug(`${error}`);

    throw `Failed to remove OpenMP flags: ${error}`;
  }
}

async function acquireUtilsLinux(input: UtilsInput) {
  // qpdf is needed by `--as-cran`
  if (input === "false") {
    core.info("Skipping Linux utils, `install-linux-utils` is false.");
    return;
  }

  const pkgs = ["qpdf", "devscripts", "ghostscript"];
  try {
    await exec.exec(
      `sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ${pkgs.join(" ")}`,
    );
  } catch (error) {
    core.debug(`${error}`);
    const msg = `Failed to install Linux utils (${pkgs.join(", ")}) with apt-get: ${error}`;
    reportUtilsFailure("install-linux-utils", msg, input === "true");
  }
}

async function acquireRUbuntu(version: IRVersion): Promise<string> {
  //
  // Download - a tool installer intimately knows how to get the tool (and construct urls)
  //
  let downloadUrl: string = version.url;
  let fileName: string = path.basename(downloadUrl);
  let downloadPath: string | null = null;
  core.startGroup("Downloading R");

  try {
    downloadPath = await tc.downloadTool(downloadUrl);
    await io.mv(downloadPath, path.join(tempDirectory, fileName));
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to download R ${version.version} from ${downloadUrl}: ${error}`;
  }
  core.endGroup();

  //
  // Install
  //
  let extPath: string = tempDirectory;
  if (!extPath) {
    throw new Error("Temp directory not set");
  }

  try {
    await core.group("Updating system package data", async () => {
      await exec.exec(
        "sudo DEBIAN_FRONTEND=noninteractive apt-get update -y",
      );
    });
    // gdebi-core is needed to install R
    await core.group("Installing R system requirements", async () => {
      await exec.exec(
        "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y gdebi-core",
      );
    });
    await core.group("Installing R", async () => {
      await exec.exec("sudo gdebi", [
        "--non-interactive",
        path.join(tempDirectory, fileName),
      ]);
    });
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to install R: ${error}`;
  }

  //
  // Add symlinks to the installed R to the path
  //
  //
  let rdir =
    version.type == "next" || version.type == "devel"
      ? version.type
      : version.version;
  try {
    await exec.exec("sudo ln", [
      "-sf",
      path.join("/opt", "R", rdir, "bin", "R"),
      "/usr/local/bin/R",
    ]);
    await exec.exec("sudo ln", [
      "-sf",
      path.join("/opt", "R", rdir, "bin", "Rscript"),
      "/usr/local/bin/Rscript",
    ]);
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to setup symlinks to R: ${error}`;
  }

  return "/usr/local/bin";
}

async function acquireRMacOS(version: IRVersion): Promise<string> {
  //
  // Download - a tool installer intimately knows how to get the tool (and construct urls)
  //
  let downloadUrl: string = version.url;
  let fileName: string = path.basename(downloadUrl);
  let downloadPath: string | null = null;
  try {
    downloadPath = await tc.downloadTool(downloadUrl);
    await io.mv(downloadPath, path.join(tempDirectory, fileName));
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to download R ${version.version} from ${downloadUrl}: ${error}`;
  }

  //
  // Extract
  //
  let extPath: string = tempDirectory;
  if (!extPath) {
    throw new Error("Temp directory not set");
  }

  try {
    await exec.exec("sudo", [
      "installer",
      "-allowUntrusted",
      "-dumplog",
      "-pkg",
      path.join(tempDirectory, fileName),
      "-target",
      "/",
    ]);
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to install R: ${error}`;
  }

  // Remove homebrew R from the PATH
  try {
    await exec.exec("brew", ["unlink", "r"] , { silent: true });
  } catch (error) {
    core.debug(`${error}`);
  }

  // Older R versions on newer macOS cannot create a symlink to R and
  // Rscript, we'll need to do it manually.
  try {
    await exec.exec("sudo ln", [
      "-sfv",
      "/Library/Frameworks/R.framework/Resources/bin/R",
      "/usr/local/bin/R",
    ]);
    await exec.exec("sudo ln", [
      "-sfv",
      "/Library/Frameworks/R.framework/Resources/bin/Rscript",
      "/usr/local/bin/Rscript",
    ]);
  } catch (error) {
    core.debug(`${error}`);
    core.debug("Marching on despite failed symlink creation.");
  }

  return "/";
}

async function acquireRWindows(version: IRVersion): Promise<string> {
  if (core.getInput("install-r") !== "true") {
    return "";
  }
  let fileName: string = path.basename(version.url);
  let downloadPath: string | null = null;
  try {
    downloadPath = await tc.downloadTool(version.url);
    await io.mv(downloadPath, path.join(tempDirectory, fileName));
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to download R ${version.version} from ${version.url}: ${error}`;
  }

  //
  // Install
  //
  let extPath: string = tempDirectory;
  if (!extPath) {
    throw new Error("Temp directory not set");
  }

  try {
    await exec.exec(path.join(tempDirectory, fileName), [
      "/VERYSILENT",
      "/SUPPRESSMSGBOXES",
      "/DIR=C:\\R",
    ]);
  } catch (error) {
    core.debug(`${error}`);
    throw `Failed to install R: ${error}`;
  }

  core.addPath(`C:\\R\\bin`);

  return "";
}

async function getRtoolsUrl(version: string): Promise<string> {
  const arch = ARCH == "arm64" || ARCH == "aarch64" ? "aarch64" : "x86_64";
  const url = "https://api.r-hub.io/rversions/rtools-versions/" + arch;
  const versions = await getJSON<IRtoolsVersion[]>(url);
  if (!versions) {
    throw new Error(`Failed to query Rtools versions at ${url}.`);
  }
  const match = versions.find((v) => v.version == version);
  if (!match) {
    const available = versions.map((v) => v.version).join(", ");
    throw new Error(
      `Unknown Rtools version '${version}' for ${arch}. ` +
        `Available versions: ${available}.`,
    );
  }
  return match.url;
}

async function acquireRtools(version: IRVersion) {
  var rtoolsVersion: string = "",
    downloadUrl: string = "";
  const inpver = core.getInput("rtools-version");
  if (inpver == "none") {
    console.log("Skipping RTools installation, as requested");
    return;
  } else if (inpver == "") {
    rtoolsVersion = version.rtools || "error";
    downloadUrl = version.rtools_url || "error";
  } else {
    rtoolsVersion = inpver;
    downloadUrl = await getRtoolsUrl(rtoolsVersion);
  }

  const versionNumber = parseInt(rtoolsVersion || "error");
  const rtools45 = versionNumber >= 45;
  const rtools44 = !rtools45 && versionNumber >= 44;
  const rtools43 = !rtools45 && !rtools44 && versionNumber >= 43;
  const rtools42 = !rtools45 && !rtools44 && !rtools43 && versionNumber >= 41;
  const rtools40 = !rtools45 && !rtools44 && !rtools43 && !rtools42 && versionNumber >= 40;
  const rtools3x = !rtools45 && !rtools44 && !rtools43 && !rtools42 && !rtools40;
  var fileName = path.basename(downloadUrl);

  // If Rtools is already installed just return, as there is a message box
  // which hangs the build otherwise.
  const suffix = version.url.match("aarch64") ? "-aarch64" : "";
  if (
    (rtools45 && fs.existsSync("C:\\Rtools45" + suffix)) ||
    (rtools44 && fs.existsSync("C:\\Rtools44" + suffix)) ||
    (rtools43 && fs.existsSync("C:\\Rtools43" + suffix)) ||
    (rtools42 && fs.existsSync("C:\\Rtools42" + suffix)) ||
    (rtools40 && fs.existsSync("C:\\Rtools40" + suffix)) ||
    (rtools3x && fs.existsSync("C:\\Rtools" + suffix))
  ) {
    core.debug(
      "Skipping Rtools installation as a suitable Rtools is already installed",
    );
  } else {
    console.log(`Downloading ${downloadUrl}...`);
    let downloadPath: string | null = null;
    try {
      downloadPath = await tc.downloadTool(downloadUrl);
      await io.mv(downloadPath, path.join(tempDirectory, fileName));
    } catch (error) {
      core.debug(`${error}`);
      throw `Failed to download Rtools from ${downloadUrl}: ${error}`;
    }

    try {
      await exec.exec(path.join(tempDirectory, fileName), [
        "/VERYSILENT",
        "/SUPPRESSMSGBOXES",
      ]);
    } catch (error) {
      core.debug(`${error}`);

      throw `Failed to install Rtools: ${error}`;
    }
  }
  // we never want patches (by default)
  let addpath = core.getInput("windows-path-include-rtools") === "true";
  core.exportVariable("_R_INSTALL_TIME_PATCHES_", "no");
  if (rtools45) {
    if (ARCH == "arm64") {
      core.exportVariable("RTOOLS45_AARCH64_HOME", "C:\\rtools45-aarch64");
      if (addpath) {
        core.addPath(`C:\\rtools45-aarch64\\usr\\bin`);
        core.addPath(
          `C:\\rtools45-aarch64\\aarch64-w64-mingw32.static.posix\\bin`,
        );
      }
    } else {
      core.exportVariable("RTOOLS45_HOME", "C:\\rtools45");
      if (addpath) {
        core.addPath(`C:\\rtools45\\usr\\bin`);
        core.addPath(`C:\\rtools45\\x86_64-w64-mingw32.static.posix\\bin`);
      }
    }
  } else if (rtools44) {
    if (ARCH == "arm64") {
      core.exportVariable("RTOOLS44_AARCH64_HOME", "C:\\rtools44-aarch64");
      if (addpath) {
        core.addPath(`C:\\rtools44-aarch64\\usr\\bin`);
        core.addPath(
          `C:\\rtools44-aarch64\\aarch64-w64-mingw32.static.posix\\bin`,
        );
      }
    } else {
      core.exportVariable("RTOOLS44_HOME", "C:\\rtools44");
      if (addpath) {
        core.addPath(`C:\\rtools44\\usr\\bin`);
        core.addPath(`C:\\rtools44\\x86_64-w64-mingw32.static.posix\\bin`);
      }
    }
  } else if (rtools43) {
    core.exportVariable("RTOOLS43_HOME", "C:\\rtools43");
    if (addpath) {
      core.addPath(`C:\\rtools43\\usr\\bin`);
      core.addPath(`C:\\rtools43\\x86_64-w64-mingw32.static.posix\\bin`);
    }
  } else if (rtools42) {
    core.exportVariable("RTOOLS42_HOME", "C:\\rtools42");
    if (addpath) {
      core.addPath(`C:\\rtools42\\usr\\bin`);
      core.addPath(`C:\\rtools42\\x86_64-w64-mingw32.static.posix\\bin`);
    }
  } else if (rtools40) {
    core.exportVariable("RTOOLS40_HOME", "C:\\rtools40");
    if (addpath) {
      core.addPath(`C:\\rtools40\\usr\\bin`);
      // If we use Rtools40 and R 4.2.0 or later, then we need to add this
      // to the path, because GHA might put a different gcc on the PATH,
      // and R 4.2.x picks that up. We do this for R-devel, R-next and
      // every numeric version that is not 4.0.x and 4.1.x. (For 3.x.y
      // Rtools3.x is selected.) Issue #610.
      if (semver.gte(version.version, "4.2.0")) {
        core.addPath(`C:\\rtools40\\ucrt64\\bin`);
      }
    }
    if (core.getInput("update-rtools") === "true") {
      try {
        await exec.exec("c:\\rtools40\\usr\\bin\\bash.exe", [
          "--login",
          "-c",
          "pacman -Syu --noconfirm",
        ]);
      } catch (error) {
        core.debug(`${error}`);
        throw `Failed to update rtools40 libraries: ${error}`;
      }
    }
  } else {
    // rtools3x
    if (addpath) {
      core.addPath(`C:\\Rtools\\bin`);
      if (core.getInput("windows-path-include-mingw") === "true") {
        core.addPath(`C:\\Rtools\\mingw_64\\bin`);
      }
    }
  }
}

async function acquireGsWindows() {
  await core.group("Downloading and installing Ghostscript", async () => {
    const dlpath = await tc.downloadTool(
      "https://github.com/r-lib/actions-files/releases/download/v1.0.0/ghostscript-10.03.0-win.zip",
    );
    const extractionPath = await tc.extractZip(dlpath);
    await io.cp(extractionPath, "c:/program files/gs", {
      recursive: true,
      force: false,
    });
  });
}

function shouldUsePublicRspm(): boolean {
  const input = core.getInput("use-public-rspm");
  if (input === "always") return true;
  if (input === "false") return false;
  // not win/linux/macos -> false
  if (!IS_WINDOWS && !IS_LINUX && !IS_MAC) return false;
  // non-intel windows -> false
  if (IS_WINDOWS && ARCH !== 'x86_64') return false;
  // otherwise windows, linux or macos -> true
  return true;
}

async function setupRLibrary(version: IRVersion) {
  let profilePath: fs.PathLike | fs.promises.FileHandle;
  if (IS_WINDOWS) {
    profilePath = path.join(
      process.env["USERPROFILE"] || "C:\\",
      "Documents",
      ".Rprofile",
    );
  } else {
    profilePath = path.join(process.env["HOME"] || "/Users", ".Rprofile");
  }
  core.debug("R profile is at " + profilePath);

  let rspm = process.env["RSPM"] ? `'${process.env["RSPM"]}'` : "NULL";

  if (rspm === "NULL" && shouldUsePublicRspm()) {
    // if we are on R 3.6.x, we use an RSPM snapshot
    const pin36: boolean =
      !process.env['RSPM_PIN_3_6'] && !!version.version.match(/^3[.]6[.]/);
    const snapshot: string = pin36 ? "2024-05-25" : "latest";

    if (IS_WINDOWS) {
      rspm = `'https://packagemanager.posit.co/cran/${snapshot}'`;
    }
    if (IS_LINUX) {
      let codename = "";
      try {
        await exec.exec("lsb_release", ["--short", "--codename"], {
          listeners: {
            stdout: (data: Buffer): string => (codename += data.toString()),
          },
        });
      } catch (error) {
        core.debug(`${error}`);

        throw `Failed to query the linux version: ${error}`;
      }
      codename = codename.trim();

      rspm = `'https://packagemanager.posit.co/cran/__linux__/${codename}/${snapshot}'`;
    }
    if (IS_MAC) {
      rspm = `'https://packagemanager.posit.co/cran/${snapshot}'`;
    }
  }

  if (rspm !== "NULL") {
    let rspm_noq = rspm.replace(/^'|'$/g, "");
    core.exportVariable("RSPM", rspm_noq);
    core.exportVariable("RENV_CONFIG_REPOS_OVERRIDE", rspm_noq);
  }

  const cran_input = core.getInput("cran") || process.env["CRAN"];
  const cran = `'${cran_input || "https://cran.rstudio.com"}'`;

  // Some R installations set up a preferred mirror themselves, e.g. the
  // Windows ARM64 builds. We only override these if the repository was
  // requested explicitly.
  let forced: string[] = [];
  if (process.env["RSPM"]) forced.push('"RSPM"');
  if (cran_input) forced.push('"CRAN"');
  const force = forced.join(", ");

  let user_agent;

  if (core.getInput("http-user-agent") === "release") {
    let os = IS_WINDOWS ? "win" : IS_MAC ? "macos" : "tarball";

    let version = await getReleaseVersion(os);
    user_agent = `sprintf("R/${version} R (${version} %s) on GitHub Actions", paste(R.version$platform, R.version$arch, R.version$os))`;
  } else {
    user_agent =
      core.getInput("http-user-agent") === "default" ||
      core.getInput("http-user-agent") === ""
        ? 'sprintf("R/%s R (%s) on GitHub Actions", getRversion(), paste(getRversion(), R.version$platform, R.version$arch, R.version$os))'
        : `"${core.getInput("http-user-agent")}"`;
  }

  const repos_raw = core.getMultilineInput("extra-repositories", { trimWhitespace: true });
  let extra_repositories = "";

  if (repos_raw.length > 0) {
    extra_repositories = repos_raw
      .flatMap((x) => x.split(/[\s,]+/))
      .filter((x) => x.length > 0)
      .map((x) => `"${x}"`)
      .join(",");
    extra_repositories = ",\n    " + extra_repositories;
  }

  await fs.promises.writeFile(
    profilePath,
    `Sys.setenv("PKGCACHE_HTTP_VERSION" = "2")
local({
  # The 'repos' option is not set yet while the profile files are sourced. It is
  # utils' .onLoad() that reads R_HOME/etc/repositories (or ~/.R/repositories),
  # and only 'base' is loaded at this point. Load utils here, both to see the
  # repositories that this R installation has set up, and because .onLoad()
  # would skip them altogether, once we have set the option ourselves.
  loadNamespace("utils")
  # Repositories that this R installation has set up already, e.g. in its
  # site profile. "@CRAN@" is a placeholder, not an actual repository.
  set <- getOption("repos")
  set <- set[!is.na(set) & set != "@CRAN@" & names(set) != ""]
  repos <- c(
    RSPM = ${rspm},
    CRAN = ${cran}${extra_repositories}
  )
  # Keep the repositories that are already set, unless they were requested
  # explicitly, and also keep the ones we don't know about.
  keep <- setdiff(intersect(names(set), names(repos)), c(${force}))
  repos[keep] <- set[keep]
  options(repos = c(repos, set[setdiff(names(set), names(repos))]))
})
options(
  Ncpus = ${core.getInput("Ncpus")},
  HTTPUserAgent = ${user_agent}
)\n`,
  );

  // Make R_LIBS_USER
  io.mkdirP(process.env["R_LIBS_USER"] || path.join(tempDirectory, "Library"));
}

async function getLinuxPlatform(): Promise<string> {
  if (process.env.SETUP_R_LINUX_PLATFORM) {
    return process.env.SETUP_R_LINUX_PLATFORM;
  } else {
    const info = await osInfo();
    return "linux-" + info.id + "-" + info.version_id;
  }
}

function setREnvironmentVariables() {
  core.exportVariable("R_LIBS_USER", path.join(tempDirectory, "Library"));
  core.exportVariable("TZ", "UTC");
  core.exportVariable("_R_CHECK_SYSTEM_CLOCK_", "FALSE");
  if (!process.env["NOT_CRAN"]) core.exportVariable("NOT_CRAN", "true");
}

async function getJSON<T>(url: string): Promise<T | undefined> {
  const maxAttempts = 4;
  const requestTimeoutMs = 15000;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let reason: string;

    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "setup-r" },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });

      if (response.ok) return (await response.json()) as T;

      // A 404 -- like any status that is not a 5xx, 429 or 408 -- is a
      // stable answer the callers depend on (to fall back, or to report
      // "Failed to resolve"), so return it without retrying.
      if (
        response.status < 500 &&
        response.status !== 429 &&
        response.status !== 408
      ) {
        core.debug(`Request to ${url} returned HTTP ${response.status}`);
        return undefined;
      }

      reason = `server responded with HTTP ${response.status}`;
    } catch (error) {
      reason = `${error}`;
    }

    // Transient failure: record it at debug (as elsewhere in this file)
    // and retry with exponential backoff. Once attempts are exhausted,
    // return undefined like the stable non-OK case above and let the
    // caller decide (determineVersion's macOS fallback / "Failed to
    // resolve" error, getReleaseVersion's empty-version degradation).
    core.debug(
      `Request to ${url} failed (attempt ${attempt}/${maxAttempts}): ${reason}`,
    );

    if (attempt >= maxAttempts) return undefined;

    const backoffMs = 1000 * 5 ** (attempt - 1);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }

  return undefined;
}

// Need to keep this for setting the HTTP User-Agent header to
// R-release for RSPM
async function getReleaseVersion(platform: string): Promise<string> {
  const tags = (await getJSON<IRRef>(
    util.format("https://api.r-hub.io/rversions/r-release-%s", platform),
  )) || { version: "" };

  return tags.version;
}

export async function determineVersion(version: string): Promise<IRVersion> {
  // A temporary hack to make these work
  if (
    version == "latest" ||
    version == "4" ||
    version == "4.x" ||
    version == "4.x.x"
  ) {
    version = "release";
  } else if (version == "3" || version == "3.x" || version == "3.x.x") {
    version = "3.6.3";
  } else if (version.endsWith(".x")) {
    version = version.replace(/[.]x$/, "");
  }
  if (version.startsWith("oldrel-")) {
    version = version.replace(/^oldrel[-]/, "oldrel/");
  }

  let os: string = OS != "linux" ? OS : await getLinuxPlatform();
  let url: string =
    "https://api.r-hub.io/rversions/resolve/" + version + "/" + os;
  if (ARCH) {
    url = url + "/" + ARCH;
  }
  var tags = await getJSON<IRVersion>(url);

  if (!tags) {
    // if arm mac, try intel as well
    if (OS == "mac" && ARCH == "arm64") {
      let url2: string =
	"https://api.r-hub.io/rversions/resolve/" + version + "/" + OS;
      tags = await getJSON<IRVersion>(url2);
      if (!tags) {
        throw new Error(`Failed to resolve R version ${version} at ${url} and ${url2}`);
      }
    }
    throw new Error(`Failed to resolve R version ${version} at ${url}.`);
  }

  return tags;
}
