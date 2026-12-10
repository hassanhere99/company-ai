import lock from '../../../../evals/model-lock.json';

/**
 * The settings that change how the assistant behaves, pinned in `evals/model-lock.json`. The config
 * defaults below come from it, so changing a model, a threshold or the prompt set means editing that
 * one file, which the model-change gate (docs/LAYER-8.md) then holds to a measured baseline.
 */
export const MODEL_LOCK = lock;
