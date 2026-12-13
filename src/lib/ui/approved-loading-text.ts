 
// rejects loading copy written inline in a component, matched against the vocabulary in loading-vocabulary.json next to this
// file: import the approved entry from here. A new entry needs design approval (DESIGN.md UXR-6) and lands in the same PR as
// the component that uses it. Skeletons and spinners need no text.
export const APPROVED_LOADING_TEXT = {
  // The AI reply pill (approved mock; en.json `thinking`).
  thinking: 'AI is thinking...',
} as const;
