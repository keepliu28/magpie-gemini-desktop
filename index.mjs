import { buildTools } from "./lib/tools.mjs"

export const GeminiDesktopTools = async (input = {}) => ({
  tool: buildTools(input),
})
