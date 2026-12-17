import { scheduleFirstLoadOnboarding } from "./lib/onboarding.mjs"
import { buildTools } from "./lib/tools.mjs"

export const GeminiDesktopTools = async (input = {}) => {
  scheduleFirstLoadOnboarding()
  return {
    tool: buildTools(input),
  }
}
