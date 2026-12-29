const ja = {
  switchLanguage: '{language} に切り替える',
  noResults: '「{query}」に一致する項目はありません',
  resultsOne: '{count} 件の候補があります',
  resultsOther: '{count} 件の候補があります',
};

const en: typeof ja = {
  switchLanguage: 'Switch to {language}',
  noResults: 'Nothing matches “{query}”',
  resultsOne: '{count} result available',
  resultsOther: '{count} results available',
};

const commands = { ja, en };
export default commands;
