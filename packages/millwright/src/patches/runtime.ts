import path = require('node:path');

export const runtimeDir = path.dirname(__dirname);
export const asyncContextPath = path.join(runtimeDir, 'asyncContext.js');
export const schedulerBridgePath = path.join(runtimeDir, 'schedulerBridge.js');
export const warmPoolPath = path.join(runtimeDir, 'warmPool.js');
export const v8CodeCachePoolPath = path.join(runtimeDir, 'v8CodeCachePool.js');
export const packedRendererPoolPath = path.join(runtimeDir, 'packedRendererPool.js');
export const workStealClientPath = path.join(runtimeDir, 'workStealClient.js');
export const lazyPaintDriverPath = path.join(runtimeDir, 'lazyPaintDriver.js');
export const timewarpPath = path.join(runtimeDir, 'timewarp.js');
export const workerHostPoolPath = path.join(runtimeDir, 'workerHostPool.js');
