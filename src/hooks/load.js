import { useState, useEffect } from 'react';
import { MAX_LENGTH } from '../utils/Board.jsx';
import { WORDS } from '../data/words.js';

// Building the dictionary is synchronous and relatively expensive. Cache it at
// module scope so every component that needs the word list shares one copy.
let dictionaryCache = null;

export const buildDictionary = () => {
  if (dictionaryCache) return dictionaryCache;

  const englishWords = new Set();
  const wordStarts = new Set();

  WORDS.forEach(word => {
    const strippedWord = word.trim().toLowerCase();
    if (strippedWord.length === 0 || strippedWord.length > MAX_LENGTH) {
      return;
    }
    englishWords.add(strippedWord);
    for (let i = 3; i <= strippedWord.length; i++) {
      wordStarts.add(strippedWord.substring(0, i));
    }
  });

  dictionaryCache = { englishWords, wordStarts };
  return dictionaryCache;
};

const useLoad = () => {
  const [englishWords, setEnglishWords] = useState(
    () => dictionaryCache?.englishWords ?? new Set()
  );
  const [wordStarts, setWordStarts] = useState(
    () => dictionaryCache?.wordStarts ?? new Set()
  );
  const [loading, setLoading] = useState(!dictionaryCache);
  const [error, setError] = useState(null);

  useEffect(() => {
    try {
      const { englishWords: words, wordStarts: starts } = buildDictionary();
      setEnglishWords(words);
      setWordStarts(starts);
      setLoading(false);
      setError(null);
    } catch (err) {
      console.error('Fail to Load Word List:', err);
      setError(err.message || 'Unknown error');
      setLoading(false);
    }
  }, []);

  return { englishWords, wordStarts, loading, error };
};

export default useLoad;
