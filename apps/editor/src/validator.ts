/* Formal validation (veraPDF) for the editor: the desktop app's bundled copy, else the MCP server's. */
import { PdfValidator, validation } from '@ustapdf/core';
import { desktop } from './app';
import { bridge } from './bridge';

const desktopHas = async () => !!(desktop?.validate && (await desktop.validatorAvailable?.()));

export const editorValidator: PdfValidator = {
  async available() {
    return (await desktopHas()) || bridge.connected;
  },
  async validate(bytes, profile) {
    if (await desktopHas()) return validation.parseVeraPdfReport(await desktop!.validate!(bytes, profile));
    if (bridge.connected) return bridge.validate(bytes, profile);
    throw new Error('veraPDF runs in the desktop app or through the UstaPDF MCP server; this browser tab has neither');
  },
};
