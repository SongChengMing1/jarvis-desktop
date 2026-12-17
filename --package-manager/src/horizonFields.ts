// Match specific disciplines before broader ones, including traditional Chinese
// category names. A search keyword such as “效应” alone is not a discipline.
const disciplines: [string, RegExp][] = [
  ['人工智能', /人工智[能慧]|机器学习|機器學習|深度[学學][习習]|神[经經][网網][络絡]|[语語]言模型|machine learning|neural network/i],
  ['计算机科学', /计算机|計算機|電腦|电脑|演算法|算法|[软軟][件體]|[编編]程|資料結構|数据结构|[资資]料[库庫]|数据库|信息安全|密[码碼][学學]|algorithm|computer science/i],
  ['统计学', /[统統][计計][学學]|[统統][计計]推[断斷]|[概機机]率[论論]|[概機机]率分[布佈]|抽[样樣]|[概機机]率[統统][計计]|回[归歸]分析|[随隨][机機][变變][量數]|辛普森[悖佯][论謬]|statistics|probability theory/i],
  ['认知心理学', /[认認]知偏|[认認]知心理|[记記][忆憶](?!体|體)|知[觉覺]|注意力|曼德拉效[应應]|cognitive bias|mandela effect/i],
  ['心理学', /心理[学學]|[从從][众眾]|行[为為]科[学學]|旁[观觀]者效[应應]|安慰[剂劑]|psychology/i],
  ['经济学', /[经經][济濟]|金融|[货貨][币幣]|[证證]券|[贸貿]易|供[给給需]|市[场場]失[灵靈]|[边邊][际際]效用|economic|finance/i],
  ['生物学', /生物|生命科[学學]|[创創]始者效[应應]|[细細]胞|[遗遺][传傳]|基因|[进進]化[论論]|演化|[动動]物[学學]|植物[学學]|生[态態][学學]|物[种種]|biology|genetics|ecology/i],
  ['医学', /[医醫][学學療疗]|疾病|[药藥]理|[临臨]床|病理|[药藥]物|免疫|medicine|epidemiology/i],
  ['天文学', /天文|[费費]米悖[论論]|宇宙|天体|天體|行星|恒星|恆星|星系|黑洞|astronomy|cosmology/i],
  ['地球科学', /地[质質]|地球科[学學]|地理[学學]|[气氣]象|[气氣]候|海洋[学學]|[温溫]室效[应應]|geology|climate/i],
  ['化学', /化[学學]|化合物|酸[碱鹼]|溶[剂劑]|[催触觸]化[剂劑]|元素周期|元素週期|chemistry/i],
  ['数学', /[数數][学學]|博[弈奕][论論]|[賽赛]局理[论論]|代[数數]|[几幾]何|微[积積]分|拓[扑撲]|[数數][论論]|[图圖][论論]|集合[论論]|[动動]力系[统統]|[数數]列|微分方程|混沌|蝴蝶效[应應]|mathematics|geometry|algebra|butterfly effect/i],
  ['物理学', /物理|力[学學]|光[伏譜谱]|[热熱][传傳][导導]|磁[场場]|[电電]荷|量子|[电電]子伏|物[质質]波|光[学學]|光子|[电電]磁|[电電][场場]|[电電]流|相[对對][论論]|光[电電]效[应應]|多普勒|都卜勒|牛[顿頓]|[声聲]波|引力|physics|quantum|doppler effect/i],
  ['工程学', /工程[学學]|[电電]路|[电電]子[学學]|[机機]械|自[动動]化|控制[论論]|engineering/i],
  ['哲学与逻辑', /哲[学學]|芝[诺諾]悖[论論]|[逻邏][辑輯]|[伦倫]理[学學]|[认認][识識][论論]|思想[实實][验驗]|philosophy|\blogic\b/i],
  ['社会科学', /社[会會][学學]|[马馬]太效[应應]|政治[学學]|人[类類][学學]|[传傳]播[学學]|社[会會]心理|sociology/i],
  ['历史学', /[历歷]史|考古|史[学學]|history/i],
  ['语言学', /[语語]言[学學]|[语語]音[学學]|[语語]法|[词詞][汇彙]|linguistics/i],
  ['艺术与设计', /[艺藝][术術]|[设設][计計]|[绘繪][画畫]|[摄攝]影|音[乐樂]|美[学學]|建[筑築][学學]|visual design/i],
];

// Prefer the first subject mentioned in a lead, e.g. “生物学中用数学…”.
function matchDiscipline(text: string) {
  let first = text.length;
  let field: string | undefined;
  for (const [name, pattern] of disciplines) {
    const index = text.search(pattern);
    if (index < 0 || index >= first) continue;
    first = index;
    field = name;
    if (index === 0) break;
  }
  return field;
}

export function wikiField(title: string, term: string, extract: string, categories: string[] = []) {
  for (const category of categories) {
    const field = matchDiscipline(category);
    if (field) return field;
  }
  return matchDiscipline(title + ' ' + term)
    ?? matchDiscipline(extract.slice(0, 180))
    ?? '综合知识';
}
