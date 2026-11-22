import { scheduleFeatures } from '../../../kernel/work-graph.mjs';
import { envelope } from '../contracts.mjs';
import { criticalPathOrder } from '../../../common/critical-path.mjs';

export const createConflictScheduler = ({ manifest }) => ({
  async select(snapshot) {
    const selected = scheduleFeatures({
      features: snapshot.features,
      activeFeatureIds: snapshot.activeFeatureIds ?? [],
      limit: snapshot.limit,
      canDispatch: feature => !snapshot.deniedFeatureIds?.includes(feature.id),
      projectFilePolicy: snapshot.projectFilePolicy,
      candidateFeatureIds: snapshot.features.some(feature => feature.metadata?.deliveryBatch?.executionAccess)
        ? criticalPathOrder(snapshot.features) : null,
    });
    return envelope(manifest, 'intent', { operation: 'schedule', featureIds: selected.map(feature => feature.id), snapshotRevision: snapshot.revision });
  },
});
