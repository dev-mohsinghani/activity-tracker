// Electron 45 needs macOS 13, and a Mac that's too old couldn't open the app
// after updating. With this in latest-mac.yml its updater skips the version.
// It's a kernel version (22.0.0 = macOS 13). Set here because the builder's
// config check doesn't know the field.
exports.default = async ({ packager }) => {
  if (packager.platform.name !== "mac") return;
  const options = packager.platformSpecificBuildOptions;
  options.releaseInfo = { ...options.releaseInfo, minimumSystemVersion: "22.0.0" };
};
