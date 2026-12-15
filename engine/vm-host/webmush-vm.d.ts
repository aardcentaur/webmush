// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The module's JavaScript glue is Emscripten output with no declarations of
// its own; engine/vm-host gives it the type in module.ts. These patterns let
// tsc check the imports whether or not the module has been built yet (the
// gate checks types before it builds the module).

declare module "*/vm/dist/webmush-vm.js" {
  const createWebmushVM: (options: object) => Promise<unknown>;
  export default createWebmushVM;
}

// The test build (vm/build/probe), imported by tests only.
declare module "*/vm/build/probe/webmush-vm.js" {
  const createWebmushVM: (options: object) => Promise<unknown>;
  export default createWebmushVM;
}
