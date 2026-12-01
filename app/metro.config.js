// Learn more https://docs.expo.dev/guides/customizing-metro
const fs = require('fs');
const { getDefaultConfig } = require('expo/metro-config');

// On Windows the drive letter can arrive as `d:\` or `D:\` depending on how the dev server was
// started, while npm's workspace links use one fixed form. Metro compares paths case-sensitively,
// so a mismatch makes workspace packages (@tether/protocol) "not found". realpathSync.native gives
// the canonical form, the same one the links resolve to.
const projectRoot = fs.realpathSync.native(__dirname);

module.exports = getDefaultConfig(projectRoot);
