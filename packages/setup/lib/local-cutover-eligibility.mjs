import setupPackage from '../package.json' with { type: 'json' };

const installerVersion = setupPackage.version;
const LEGACY_CUTOVER_INSTALLERS = Object.freeze(['0.6.11', '0.6.12', '0.7.0', '0.7.1', '0.7.2', '0.7.3', '0.7.4', '0.7.5', '0.7.6', '0.7.7', '0.7.8', '0.8.0', installerVersion]);

export function isLegacyCutoverInstaller(version) {
  return LEGACY_CUTOVER_INSTALLERS.includes(version);
}
