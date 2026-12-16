#!/usr/bin/env node

import { stageCloudBuiltinPlugins } from "./stage-cloud-builtin-plugins.mjs";

import {
  builtinPluginStagingDefinitions,
  stageBuiltinPlugin,
} from "./builtin-plugin-staging.mjs";

for (const definition of builtinPluginStagingDefinitions) {
  await stageBuiltinPlugin(definition);
}
await stageCloudBuiltinPlugins();
