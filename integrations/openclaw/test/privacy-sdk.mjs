import { DatabaseSync as SQLite } from "node:sqlite";

export const sdk = { opens: 0 };
export const getMemoryCapabilityRegistration = () => sdk.registration();
export const listDevicePairing = () => sdk.devices();
export function registerMemoryCapability() {}

export const versions = { node: process.versions.node };
export class DatabaseSync extends SQLite {
  constructor(...args) {
    sdk.opens++;
    sdk.lastPath = args[0];
    super(...args);
  }
}
