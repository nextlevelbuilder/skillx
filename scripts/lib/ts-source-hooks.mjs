/**
 * Module resolve hook that lets a Node script import workspace TypeScript source (for example
 * `packages/contracts/src/...`) with Node's built-in type stripping (Node 22.18+). Those sources use
 * bundler-style extensionless relative imports, so an unresolved relative specifier is retried with
 * `.ts` and `/index.ts`. Register it with `module.register` before the first such import.
 */
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error;
    for (const suffix of ['.ts', '/index.ts']) {
      try {
        return await next(`${specifier}${suffix}`, context);
      } catch {
        // try the next suffix
      }
    }
    throw error;
  }
}
