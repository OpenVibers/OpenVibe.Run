'use strict';
// A saved Actor profile is a set of categories. Every desk host carries cookies and site storage; a host on an older
// Link may leave a newer category out of its export. A missing list (not an empty one, which means "cleared") says
// nothing about that category, so the earlier saved copy is kept rather than erased, and the owner is told which.
const OPTIONAL = Object.freeze({ session_origins: 'tab data' });

const omits = (exported) => Object.keys(OPTIONAL).some(c => !Array.isArray(exported && exported[c]));

function keepOmitted(saved, exported) {
    const profile = { ...exported }, kept = [];
    for (const [category, label] of Object.entries(OPTIONAL)) {
        if (Array.isArray(exported && exported[category])) continue;
        delete profile[category];
        if (!saved || !Array.isArray(saved[category])) continue;
        profile[category] = saved[category];
        if (saved[category].length) kept.push(label);
    }
    return { profile, kept };
}

const keptDetail = (kept) => kept && kept.length ? `This computer does not carry ${kept.join(' or ')}, so the earlier saved copy is kept.` : null;

module.exports = { OPTIONAL, omits, keepOmitted, keptDetail };
