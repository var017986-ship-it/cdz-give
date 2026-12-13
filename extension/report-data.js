(() => {
  const text = (value, limit = 20000) => typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, limit) : '';
  function safeImage(value) {
    if (typeof value !== 'string' || value.length > 850000 || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) return '';
    let bytes;
    try { bytes = atob(value.split(',')[1].slice(0, 40)); } catch { return ''; }
    const mime = value.slice(0, value.indexOf(';'));
    if (mime === 'data:image/png' && bytes.startsWith('\x89PNG\r\n\x1a\n')) return value;
    if (mime === 'data:image/jpeg' && bytes.startsWith('\xff\xd8\xff')) return value;
    if (mime === 'data:image/webp' && bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP') return value;
    return '';
  }
  function prepare(input) {
    if (!input || !Array.isArray(input.items) || input.items.length > 100) throw new Error('В PDF можно включить от 1 до 100 заданий.');
    let droppedImages = 0;
    let imageBudget = 2200000;
    const items = input.items.map((item, index) => {
      const source = item?.payload?.answer || item?.answer;
      if (!source || typeof source !== 'object') return null;
      const options = Array.isArray(source.options) ? source.options.slice(0, 100).map((value) => text(value, 4000)) : [];
      const indexes = Array.isArray(source.answer_indexes) && source.answer_indexes.length ? source.answer_indexes : [source.answer_index];
      const rawImage = item.previewImg || source.task_image;
      let image = safeImage(rawImage);
      if (image.length > imageBudget) image = '';
      imageBudget -= image.length;
      if (rawImage && !image) droppedImages++;
      return {
        order: index,
        taskNum: Number.isInteger(item.taskNum) && item.taskNum > 0 && item.taskNum <= 1000 ? item.taskNum : null,
        question: text(source.question), subject: text(source.subject, 120),
        answer: text(source.answer), explanation: text(source.explanation), options,
        selected: [...new Set(indexes.filter((n) => Number.isInteger(n) && n >= 0 && n < options.length))],
        confirmed: item.autoVerified === true || source.cached === true || source.status === 'verified' || source.status === 'active', image,
      };
    }).filter((item) => item && (item.question || item.answer));
    if (!items.length) throw new Error('Сначала разберите хотя бы одно задание.');
    items.sort((a, b) => (a.taskNum ?? Infinity) - (b.taskNum ?? Infinity) || a.order - b.order);
    const report = { title: text(input.title, 160) || 'Разбор заданий', items, createdAt: Date.now(), droppedImages };
    if (JSON.stringify(report).length > 3200000) throw new Error('Разбор слишком большой для одного PDF. Уменьшите число заданий.');
    return report;
  }
  globalThis.CdzReportData = { prepare, safeImage };
})();
