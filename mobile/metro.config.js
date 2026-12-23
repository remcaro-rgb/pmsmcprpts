const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
// The chat logic, texts and number formats come from the website (imported as "@web/…").
config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, "../web/lib")];

// They find packages here: the website's own node_modules may not be installed.
config.resolver.nodeModulesPaths = [path.resolve(__dirname, "node_modules")];

module.exports = config;
