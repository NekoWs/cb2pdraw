import { compile, type CompileOptions } from './lib/compile.js';

export interface Job {
  source: string;
  options: CompileOptions;
}

// The same module can be imported in a webview that disallows workers.
export { compile };

if (typeof document === 'undefined') self.onmessage = ({ data }: MessageEvent<Job>) => {
  const start = performance.now();
  try {
    // Format A's output is identical to raw. Send large strings only once.
    const { output, ...outcome } = compile(data.source, data.options);
    self.postMessage({ outcome, elapsed: performance.now() - start });
  } catch {
    self.postMessage({ error: true });
  }
};
