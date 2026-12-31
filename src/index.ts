import { type LegacyException, type LegacyResult, render } from 'sass-embedded';

import * as d from './declarations';
import { loadDiagnostic } from './diagnostics';
import { createResultsId, getRenderOptions, usePlugin } from './util';

/**
 * Helper type to note which plugin methods are defined for this plugin.
 */
type WithRequired<T, K extends keyof T> = T & { [P in K]-?: T[P] };

type ConcurrencyLimiter = <T>(task: () => Promise<T>) => Promise<T>;

function createConcurrencyLimiter(maxConcurrency: number): ConcurrencyLimiter {
  let activeTasks = 0;
  const pendingTasks: Array<() => void> = [];

  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (activeTasks >= maxConcurrency) {
      await new Promise<void>((resolve) => pendingTasks.push(resolve));
    } else {
      activeTasks += 1;
    }

    try {
      return await task();
    } finally {
      const nextTask = pendingTasks.shift();

      if (nextTask) {
        nextTask();
      } else {
        activeTasks -= 1;
      }
    }
  };
}

/**
 * `sass-embedded` starts a compiler process for each legacy `render()` call.
 * Reuse Stencil's worker limit to keep that process fan-out bounded.
 */
function getMaxConcurrentRenders(context: d.PluginCtx): number {
  const maxConcurrentWorkers = context.config.maxConcurrentWorkers;

  if (typeof maxConcurrentWorkers !== 'number' || !Number.isFinite(maxConcurrentWorkers)) {
    return 1;
  }

  return Math.max(1, Math.floor(maxConcurrentWorkers));
}

/**
 * The entrypoint of the Stencil Sass plugin
 *
 * This function creates & configures the plugin to be used by consuming Stencil projects
 *
 * For configuration details, please see the [GitHub README](https://github.com/stenciljs/sass).
 *
 * @param opts options to configure the plugin
 * @return the configured plugin
 */
export function sass(opts: d.PluginOptions = {}): WithRequired<d.Plugin, 'transform'> {
  let limitRenderConcurrency: ConcurrencyLimiter;

  return {
    name: 'sass',
    pluginType: 'css',
    /**
     * Performs the Sass file compilation
     * @param sourceText the contents of the Sass file to compile
     * @param fileName the name of the Sass file to compile
     * @param context a runtime context supplied by Stencil, providing access to the current configuration, an
     * in-memory FS, etc.
     * @returns a promise resolving to the compilation results, or null if the input is skipped
     */
    transform(sourceText: string, fileName: string, context: d.PluginCtx): Promise<d.PluginTransformResults> {
      if (!usePlugin(fileName)) {
        return Promise.resolve(null);
      }
      if (typeof sourceText !== 'string') {
        return Promise.resolve(null);
      }
      const renderOpts = getRenderOptions(opts, sourceText, fileName, context);
      const results: d.PluginTransformResults = {
        id: createResultsId(fileName),
        dependencies: [],
      };

      if (sourceText.trim() === '') {
        results.code = '';
        return Promise.resolve(results);
      }

      limitRenderConcurrency ??= createConcurrencyLimiter(getMaxConcurrentRenders(context));

      return limitRenderConcurrency(
        () =>
          new Promise<d.PluginTransformResults>((resolve) => {
            try {
              // invoke sass' compiler at this point
              render(renderOpts, (err: LegacyException, sassResult: LegacyResult): void => {
                if (err) {
                  loadDiagnostic(context, err, fileName);
                  results.code = `/**  sass error${err && err.message ? ': ' + err.message : ''}  **/`;
                  resolve(results);
                } else {
                  results.dependencies = Array.from(sassResult.stats.includedFiles).map((dep) =>
                    context.sys.normalizePath(dep),
                  );
                  results.code = sassResult.css.toString();

                  // write this css content to memory only so it can be referenced
                  // later by other plugins (autoprefixer)
                  // but no need to actually write to disk
                  context.fs.writeFile(results.id, results.code, { inMemoryOnly: true }).then(() => {
                    resolve(results);
                  });
                }
              });
            } catch (e) {
              // who knows, just good to play it safe here
              const diagnostic: d.Diagnostic = {
                level: 'error',
                type: 'css',
                language: 'scss',
                header: 'sass error',
                relFilePath: null,
                absFilePath: null,
                messageText: e,
                lines: [],
              };
              context.diagnostics.push(diagnostic);

              results.code = `/**  sass error${e && e.message ? ': ' + e.message : ''}  **/`;
              resolve(results);
            }
          }),
      );
    },
  };
}
