import type { IPlugin } from "../../@types/IPlugin.ts";
import { registerBuildGridCommand } from "./builder.ts";

const gridBuilderPlugin: IPlugin = {
  name: "gridbuilder",
  version: "1.0.0",
  description: "Build and maintain game rooms from JSON data files",

  init: () => {
    registerBuildGridCommand();
    console.log("[GridBuilder] Plugin initialized -- use @buildgrid in-game");
    return true;
  },

  remove: () => {
    console.log("[GridBuilder] Plugin removed");
  },
};

export default gridBuilderPlugin;
