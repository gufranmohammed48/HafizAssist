import { evaluateQuranLabTake } from './quranlab-feedback.js?v=62';
self.onmessage = ({ data }) => {
  try { self.postMessage({ id: data.id, result: evaluateQuranLabTake(data.input) }); }
  catch (error) { self.postMessage({ id: data.id, error: error.message }); }
};
