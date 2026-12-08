// Puts the App Intent straight into the app target: App Intents metadata is only
// extracted from the app target, so a CocoaPods-built Expo module would hide it from Siri.
const fs = require("node:fs");
const path = require("node:path");
const { IOSConfig, withXcodeProject } = require("expo/config-plugins");

const dir = path.join(__dirname, "siri");

module.exports = function withSiriShortcuts(config) {
  config = IOSConfig.XcodeProjectFile.withBuildSourceFile(config, {
    filePath: "SearchMediaIntent.swift",
    contents: fs.readFileSync(path.join(dir, "SearchMediaIntent.swift"), "utf8"),
    overwrite: true,
  });

  return withXcodeProject(config, (config) => {
    const project = config.modResults;
    const projectName = IOSConfig.XcodeUtils.getProjectName(config.modRequest.projectRoot);
    const lang = "zh-Hans.lproj";
    const supporting = path.join(config.modRequest.platformProjectRoot, projectName, "Supporting");
    fs.mkdirSync(path.join(supporting, lang), { recursive: true });
    fs.copyFileSync(
      path.join(dir, lang, "AppShortcuts.strings"),
      path.join(supporting, lang, "AppShortcuts.strings"),
    );

    const groupName = `${projectName}/Supporting/${lang}`;
    const group = IOSConfig.XcodeUtils.ensureGroupRecursively(project, groupName);
    if (!group.children.some(({ comment }) => comment === "AppShortcuts.strings")) {
      IOSConfig.XcodeUtils.addResourceFileToGroup({
        filepath: `${lang}/AppShortcuts.strings`,
        groupName,
        project,
        isBuildFile: true,
      });
    }
    return config;
  });
};
