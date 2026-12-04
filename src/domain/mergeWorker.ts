import { parentPort, workerData } from 'node:worker_threads';
import { createMergeModel } from './merge';

try {
  parentPort?.postMessage({ model: createMergeModel(workerData.base, workerData.left, workerData.right) });
} catch {
  parentPort?.postMessage({ error: '变更块计算失败，请重新加载或使用原生工具。' });
}
