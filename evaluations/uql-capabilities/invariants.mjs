const TOKEN_PATTERN = /'(?:''|[^'])*'|`(?:``|[^`])*`|"(?:""|[^"])*"|[A-Za-z_][A-Za-z0-9_]*|\s+|[().,?]|./gs;

const SQL_KEYWORDS = new Set([
    'WHERE', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'NATURAL',
    'JOIN', 'ON', 'USING', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET',
    'UNION', 'INTERSECT', 'EXCEPT', 'AS', 'AND', 'OR', 'NOT', 'EXISTS', 'FROM',
    'SELECT', 'DISTINCT', 'BY', 'ASC', 'DESC', 'NULLS', 'FIRST', 'LAST'
]);

const CLAUSE_EXIT_KEYWORDS = new Set([
    'GROUP', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT',
    'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'JOIN', 'USING', 'FROM'
]);

export function tokenizeSql(sql) {
    return sql.match(TOKEN_PATTERN) ?? [];
}

export function countPlaceholders(sql) {
    let count = 0;
    for (const token of tokenizeSql(sql)) {
        if (token === '?') count += 1;
    }
    return count;
}

export function checkPlaceholderConservation(uql) {
    const placeholders = countPlaceholders(uql.sql);
    const bindings = uql.bindings.length;
    if (placeholders === bindings) return null;
    return {
        invariant: 'placeholder_conservation',
        message: `SQL has ${placeholders} positional placeholders but bindings length is ${bindings}`
    };
}

function isIdentToken(token) {
    if (!token) return false;
    return token.startsWith('`') || token.startsWith('"') || /^[A-Za-z_]/.test(token);
}

function stripQuotes(token) {
    if (token.startsWith('`') && token.endsWith('`')) {
        return token.slice(1, -1).replace(/``/g, '`');
    }
    if (token.startsWith('"') && token.endsWith('"')) {
        return token.slice(1, -1).replace(/""/g, '"');
    }
    return token;
}

function findMatchingParen(tokens, openIndex) {
    let depth = 0;
    for (let i = openIndex; i < tokens.length; i++) {
        if (tokens[i] === '(') depth += 1;
        else if (tokens[i] === ')') {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return tokens.length - 1;
}

function parseTableRef(tokens, startIndex, aliases) {
    let j = startIndex;
    let baseName = null;
    if (tokens[j] === '(') {
        j = findMatchingParen(tokens, j) + 1;
    } else if (isIdentToken(tokens[j])) {
        baseName = stripQuotes(tokens[j]);
        j += 1;
        if (tokens[j] === '.' && isIdentToken(tokens[j + 1])) {
            baseName = stripQuotes(tokens[j + 1]);
            j += 2;
        }
    }
    if (tokens[j]?.toUpperCase() === 'AS' && isIdentToken(tokens[j + 1])) {
        aliases.add(stripQuotes(tokens[j + 1]));
        return j + 2;
    }
    if (isIdentToken(tokens[j]) && !SQL_KEYWORDS.has(tokens[j].toUpperCase())) {
        aliases.add(stripQuotes(tokens[j]));
        return j + 1;
    }
    if (baseName) aliases.add(baseName);
    return j;
}

function extractInnerAliases(bodyTokens) {
    const aliases = new Set();
    let depth = 0;
    let inFromList = false;
    for (let i = 0; i < bodyTokens.length; i++) {
        const token = bodyTokens[i];
        const upper = token.toUpperCase();
        if (token === '(') {
            depth += 1;
            continue;
        }
        if (token === ')') {
            depth = Math.max(0, depth - 1);
            continue;
        }
        if (depth !== 0) continue;
        if (upper === 'FROM' || upper === 'JOIN') {
            inFromList = true;
            i = parseTableRef(bodyTokens, i + 1, aliases) - 1;
            continue;
        }
        if (inFromList && token === ',') {
            i = parseTableRef(bodyTokens, i + 1, aliases) - 1;
            continue;
        }
        if (inFromList && (upper === 'ON' || upper === 'USING' || CLAUSE_EXIT_KEYWORDS.has(upper) || upper === 'WHERE')) {
            inFromList = false;
        }
    }
    return aliases;
}

function analyzeExistsBody(bodyTokens) {
    const innerAliases = extractInnerAliases(bodyTokens);
    const referencedAliases = new Set();
    const stack = [];
    let parenDepth = 0;

    const closeTopFrame = () => {
        const frame = stack.pop();
        if (frame.hasOr && frame.hasOuterRef) return true;
        if (frame.hasOuterRef && stack.length > 0) {
            stack[stack.length - 1].hasOuterRef = true;
        }
        return false;
    };

    for (let i = 0; i < bodyTokens.length; i++) {
        const token = bodyTokens[i];
        const upper = token.toUpperCase();
        if (upper === 'EXISTS' && bodyTokens[i + 1] === '(') {
            const closeIndex = findMatchingParen(bodyTokens, i + 1);
            const sub = analyzeExistsBody(bodyTokens.slice(i + 2, closeIndex));
            if (sub.violated) return { violated: true, freeRefs: new Set() };
            for (const ref of sub.freeRefs) {
                referencedAliases.add(ref);
                if (stack.length > 0 && !innerAliases.has(ref)) {
                    stack[stack.length - 1].hasOuterRef = true;
                }
            }
            i = closeIndex;
            continue;
        }
        if (token === '(') {
            parenDepth += 1;
            if (stack.length > 0) stack.push({ kind: 'paren', hasOr: false, hasOuterRef: false });
            continue;
        }
        if (token === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
            if (stack.length > 0 && stack[stack.length - 1].kind === 'paren') {
                if (closeTopFrame()) return { violated: true, freeRefs: new Set() };
            }
            continue;
        }
        if (parenDepth === 0) {
            if (upper === 'WHERE' || upper === 'ON' || upper === 'HAVING') {
                while (stack.length > 0) {
                    if (closeTopFrame()) return { violated: true, freeRefs: new Set() };
                }
                stack.push({ kind: 'clause', hasOr: false, hasOuterRef: false });
                continue;
            }
            if (CLAUSE_EXIT_KEYWORDS.has(upper)) {
                while (stack.length > 0) {
                    if (closeTopFrame()) return { violated: true, freeRefs: new Set() };
                }
                continue;
            }
        }
        if (token === '.' && i > 0 && isIdentToken(bodyTokens[i - 1])) {
            const qual = stripQuotes(bodyTokens[i - 1]);
            referencedAliases.add(qual);
            if (stack.length > 0 && !innerAliases.has(qual)) {
                stack[stack.length - 1].hasOuterRef = true;
            }
        } else if (stack.length > 0 && upper === 'OR') {
            stack[stack.length - 1].hasOr = true;
        }
    }
    while (stack.length > 0) {
        if (closeTopFrame()) return { violated: true, freeRefs: new Set() };
    }
    const freeRefs = new Set([...referencedAliases].filter(alias => !innerAliases.has(alias)));
    return { violated: false, freeRefs };
}

export function hasDisjunctiveExistsCorrelation(sql) {
    const tokens = tokenizeSql(sql).filter(token => !/^\s+$/.test(token));
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].toUpperCase() === 'EXISTS' && tokens[i + 1] === '(') {
            const closeIndex = findMatchingParen(tokens, i + 1);
            if (analyzeExistsBody(tokens.slice(i + 2, closeIndex)).violated) return true;
            i = closeIndex;
        }
    }
    return false;
}

export function checkInvariants(probe, options = {}) {
    const violations = [];
    const placeholder = checkPlaceholderConservation(probe.uql);
    if (placeholder) violations.push(placeholder);
    if (!options.allowDisjunctiveExists && hasDisjunctiveExistsCorrelation(probe.uql.sql)) {
        violations.push({
            invariant: 'conjunctive_exists_correlation',
            message: 'EXISTS subquery body contains outer-correlated OR, violating OneQuery conjunctive correlation requirement'
        });
    }
    return { ok: violations.length === 0, violations };
}
