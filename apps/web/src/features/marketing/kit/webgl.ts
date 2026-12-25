/** Every method the marketing canvases call. A new call in one of them goes here too. */
const METHODS = [
  'attachShader',
  'bindBuffer',
  'bufferData',
  'compileShader',
  'createBuffer',
  'createProgram',
  'createShader',
  'deleteBuffer',
  'deleteProgram',
  'deleteShader',
  'drawArrays',
  'enableVertexAttribArray',
  'getAttribLocation',
  'getProgramParameter',
  'getShaderInfoLog',
  'getShaderParameter',
  'getUniformLocation',
  'isContextLost',
  'linkProgram',
  'shaderSource',
  'uniform1f',
  'uniform2f',
  'uniform3f',
  'uniform3fv',
  'useProgram',
  'vertexAttribPointer',
  'viewport',
] as const satisfies readonly (keyof WebGLRenderingContext)[];

/**
 * The canvas's WebGL context, or null when it cannot draw. A truthy context is not
 * proof: automation browsers and anti-fingerprinting extensions return stubs with some
 * or none of the methods, and a lost context creates null shaders. Either one throws in
 * the caller's effect, and React then replaces the whole page with the error page.
 */
export function getUsableWebgl(
  canvas: HTMLCanvasElement,
  attributes: WebGLContextAttributes,
): WebGLRenderingContext | null {
  const gl = canvas.getContext('webgl', attributes);
  if (!gl || METHODS.some((method) => typeof gl[method] !== 'function') || gl.isContextLost()) return null;
  return gl;
}
