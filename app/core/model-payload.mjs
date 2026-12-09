export const temperaturePresets = Object.freeze({steady: 0.7, natural: 0.9, lively: 1.15});

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export function modelPayload(config, messages, {stream = false, responseFormat} = {}) {
  const visual = messages.some(
    message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')
  );
  const model = visual && config.visionModel ? config.visionModel : config.model;
  const temperature = Object.hasOwn(temperaturePresets, config.temperaturePreset)
    ? temperaturePresets[config.temperaturePreset]
    : config.temperature;
  // JSON Schema decoding has been verified for the local Xingnu service. Other
  // compatible endpoints keep their existing request contract.
  const useSchema = responseFormat && model === 'xingnu-local' && localHosts.has(URL.parse(config.baseUrl)?.hostname);
  return {
    model,
    messages,
    max_tokens: config.maxOutputTokens || 1200,
    stream: Boolean(stream),
    ...(temperature == null ? {} : {temperature}),
    ...(useSchema ? {response_format: responseFormat} : {}),
  };
}
