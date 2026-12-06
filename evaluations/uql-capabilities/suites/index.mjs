import aggregates from './aggregates.mjs';
import bindings from './bindings.mjs';
import correlations from './correlations.mjs';
import joinedGroups from './joined-groups.mjs';
import orderingSelection from './ordering-selection.mjs';
import partitionLatest from './partition-latest.mjs';
import projections from './projections.mjs';
import temporal from './temporal.mjs';

export const suites = [
    aggregates,
    bindings,
    correlations,
    orderingSelection,
    joinedGroups,
    temporal,
    partitionLatest,
    projections
];
