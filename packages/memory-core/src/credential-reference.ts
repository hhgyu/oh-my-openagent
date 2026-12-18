// Shared by JavaScript and the pre-commit hook's POSIX ERE scanner.
export const ENV_NAME = "[A-Za-z_][A-Za-z0-9_]*"
export const BALANCED_REFERENCE = `(\\$\\{${ENV_NAME}\\}|\\{\\{[^}]*\\}\\}|\\[[A-Za-z]+\\])`
export const DOUBLE_UNIT = `([^"\\\\]|\\\\.)`
export const SINGLE_UNIT = `([^'\\\\]|\\\\.)`
export const ENV_REFERENCE = `((process\\.)?env\\.|\\$)${ENV_NAME}`
const QUOTED_NAME = `("[^"]*"|'[^']*')`
const COMPLETE_REFERENCE = `(${ENV_REFERENCE}|${BALANCED_REFERENCE}|os\\.environ(\\.get\\(${QUOTED_NAME}\\)|\\[${QUOTED_NAME}\\]))`
export const REFERENCE_WITH_LITERAL = `${COMPLETE_REFERENCE}+("${DOUBLE_UNIT}+"|'${SINGLE_UNIT}+')`
