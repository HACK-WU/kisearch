import { createQoderModule, QODER_CN_PROFILE } from '../qoder/installer.js';
import { qoderCnAdapter } from './adapter.js';

export const qoderCnModule = createQoderModule(QODER_CN_PROFILE, qoderCnAdapter);
