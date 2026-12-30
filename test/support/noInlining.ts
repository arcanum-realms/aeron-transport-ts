// The setup file of the vitest project `no-inlining` (spec D127): V8 inlines nothing but its smallest functions. A call
// that takes or returns a double then always makes its heap number, where by default that depends on what V8 compiled
// before and so on the process: a hot path that allocates in one process of six fails here in every run.
import v8 from 'node:v8';

v8.setFlagsFromString('--max-inlined-bytecode-size-cumulative=0');
