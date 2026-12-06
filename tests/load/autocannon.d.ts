declare module 'autocannon' {
  interface Options {
    url: string;
    connections?: number;
    duration?: number;
    headers?: Record<string, string>;
  }
  function autocannon(opts: Options): Promise<Record<string, unknown>>;
  namespace autocannon {
    function printResult(result: Record<string, unknown>): string;
  }
  export = autocannon;
}

