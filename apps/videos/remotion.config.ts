import { webpack } from "@remotion/bundler";
import { Config } from "@remotion/cli/config";
import { enableTailwind } from "@remotion/tailwind-v4";
import path from "node:path";

const siteSrc = path.resolve(process.cwd(), "../website/src");

Config.overrideWebpackConfig((current) => {
  const config = enableTailwind(current);
  return {
    ...config,
    resolve: {
      ...config.resolve,
      alias: {
        ...(config.resolve?.alias as Record<string, string> | undefined),
        // Site pages render from snapshot data; the real server functions need TanStack Start's compiler.
        [path.join(siteSrc, "lib/server-fns.ts")]: path.resolve("src/site/server-fns.stub.ts"),
        "#": siteSrc,
      },
    },
    plugins: [
      ...(config.plugins ?? []),
      // The site reads Vite's import.meta.env; leave the API base unset so nothing fetches.
      new webpack.DefinePlugin({ "import.meta.env": JSON.stringify({ PROD: false, DEV: false }) }),
    ],
  };
});
