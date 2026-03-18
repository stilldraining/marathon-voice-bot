// Simple timestamped logger with stage timing

export function log(stage: string, message: string): void {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[${ts}] [${stage}] ${message}`);
}

export function timer(stage: string): () => void {
  const start = performance.now();
  return () => {
    const elapsed = (performance.now() - start).toFixed(0);
    log(stage, `${elapsed}ms`);
  };
}
