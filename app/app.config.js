// Extends app.json. google-services.json (Firebase, needed for Android push) is not in git:
// EAS builds get it from the GOOGLE_SERVICES_JSON file variable (`eas env:create --type file`),
// local builds read ./google-services.json if it exists.
const fs = require('fs');
const path = require('path');

module.exports = ({ config }) => {
  const local = path.join(__dirname, 'google-services.json');
  const googleServicesFile = process.env.GOOGLE_SERVICES_JSON ?? (fs.existsSync(local) ? './google-services.json' : undefined);
  return {
    ...config,
    android: { ...config.android, ...(googleServicesFile ? { googleServicesFile } : {}) },
  };
};
