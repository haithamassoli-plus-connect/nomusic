// The website's music-removal model, stored in R2 under its own hash. Never
// overwrite a hashed object: a new model gets a new URL.
export const MODEL_SHA256 = '057482844476ac17c113c18c71ac1fa061ee3fd8fdd5805dbd9610e38d19661a';
export const MODEL_BYTES = 49578685;
export const MODEL_URL = `https://files.ieasybooks.com/musicless/models/musicless-${MODEL_SHA256}.onnx`;
// The extension's Spleeter (tools/dependencies.json model_sha256), for the windows the
// website model wipes (worker.js). Fetched only for those, like the model above.
export const SPLEETER_SHA256 = '3dc5eaf764fc3c12daa4b69a295be426eb0870dbd400afe09c18d0f66e3a50de';
export const SPLEETER_BYTES = 39364042;
export const SPLEETER_URL = `https://files.ieasybooks.com/musicless/models/spleeter-2stems-${SPLEETER_SHA256}.onnx`;
export const MAX_BYTES = 100 * 1024 * 1024;
export const MAX_SECONDS = 10 * 60;
export const CACHE_NAME = 'musicless-models-v1';
