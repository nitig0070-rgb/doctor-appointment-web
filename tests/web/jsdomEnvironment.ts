import { builtinEnvironments } from "vitest/environments";

// Export Vitest's built-in jsdom environment directly so root resolution never walks above the repository.
export default builtinEnvironments.jsdom;
