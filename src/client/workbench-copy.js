// Only UI strings. The suggested prompts are editable drafts and are never sent on selection.
const copy = {
  zh: {
    title: '让想法自己运行', subtitle: '说出目标，我来安排开发、测试和审查。',
    plan: '梳理下一步', debug: '排查问题', task: '直接新建任务',
    prompts: ['帮我梳理这个项目的进展，按优先级列出下一步。', '请帮我定位这个问题。复现步骤和实际表现如下。\n'],
    pin: '置顶话题', unpin: '取消置顶', newTopic: '新建话题', open: '打开话题',
    merging: '合并中', reviewing: '检查变更', running: '持续执行',
    chars: '字', prev: '上一列', next: '下一列',
  },
  'zh-TW': {
    title: '讓想法自己運行', subtitle: '說出目標，我來安排開發、測試和審查。',
    plan: '規劃下一步', debug: '排查問題', task: '直接新增任務',
    prompts: ['請整理這個專案的進度，依優先順序列出下一步。', '請協助找出問題。重現步驟和實際結果如下。\n'],
    pin: '置頂話題', unpin: '取消置頂', newTopic: '新增話題', open: '開啟話題',
    merging: '合併中', reviewing: '檢查變更', running: '執行中',
    chars: '字', prev: '上一欄', next: '下一欄',
  },
  en: {
    title: 'Set your ideas in motion', subtitle: 'Describe your goal. I’ll coordinate development, testing and review.',
    plan: 'Plan next steps', debug: 'Investigate a bug', task: 'Create a task',
    prompts: ['Review progress on this project and prioritize the next steps.', 'Help me track down this issue. Here’s how to reproduce it and what happens.\n'],
    pin: 'Pin topic', unpin: 'Unpin topic', newTopic: 'New topic', open: 'Open topic',
    merging: 'Merging', reviewing: 'Reviewing changes', running: 'Running',
    chars: 'chars', prev: 'Previous column', next: 'Next column',
  },
  ja: {
    title: 'アイデアを動かそう', subtitle: '目標を教えてください。開発、テスト、レビューを手配します。',
    plan: '次の手順を整理', debug: '不具合を調査', task: 'タスクを作成',
    prompts: ['プロジェクトの進捗を整理し、次の手順を優先順に挙げてください。', 'この問題の原因を調べてください。再現手順と実際の動作は以下の通りです。\n'],
    pin: 'トピックを固定', unpin: '固定を解除', newTopic: '新規トピック', open: 'トピックを開く',
    merging: 'マージ中', reviewing: '変更を確認中', running: '実行中',
    chars: '文字', prev: '前の列', next: '次の列',
  },
  ko: {
    title: '아이디어를 실행해 보세요', subtitle: '목표를 알려 주시면 개발, 테스트, 검토를 조율할게요.',
    plan: '다음 단계 계획', debug: '문제 조사', task: '작업 만들기',
    prompts: ['프로젝트 진행 상황을 정리하고 다음 단계의 우선순위를 정해 주세요.', '문제의 원인을 찾아 주세요. 재현 단계와 실제 결과는 다음과 같습니다.\n'],
    pin: '주제 고정', unpin: '고정 해제', newTopic: '새 주제', open: '주제 열기',
    merging: '병합 중', reviewing: '변경 검토 중', running: '실행 중',
    chars: '자', prev: '이전 열', next: '다음 열',
  },
  fr: {
    title: 'Donnez vie à vos idées', subtitle: 'Décrivez votre objectif. Je coordonne le développement, les tests et la revue.',
    plan: 'Planifier la suite', debug: 'Analyser un bug', task: 'Créer une tâche',
    prompts: ['Fais le point sur ce projet et classe les prochaines étapes par priorité.', 'Aide-moi à trouver la cause du problème. Voici les étapes et le résultat obtenu.\n'],
    pin: 'Épingler le sujet', unpin: 'Détacher le sujet', newTopic: 'Nouveau sujet', open: 'Ouvrir le sujet',
    merging: 'Fusion', reviewing: 'Vérification', running: 'En cours',
    chars: 'car.', prev: 'Colonne précédente', next: 'Colonne suivante',
  },
  es: {
    title: 'Pon tus ideas en marcha', subtitle: 'Describe tu objetivo. Coordinaré el desarrollo, las pruebas y la revisión.',
    plan: 'Planificar pasos', debug: 'Investigar un fallo', task: 'Crear una tarea',
    prompts: ['Resume el progreso del proyecto y ordena los próximos pasos por prioridad.', 'Ayúdame a identificar el fallo. Estos son los pasos para reproducirlo y el resultado.\n'],
    pin: 'Fijar tema', unpin: 'Desfijar tema', newTopic: 'Nuevo tema', open: 'Abrir tema',
    merging: 'Fusionando', reviewing: 'Revisando cambios', running: 'En curso',
    chars: 'car.', prev: 'Columna anterior', next: 'Columna siguiente',
  },
  de: {
    title: 'Setze deine Ideen um', subtitle: 'Nenne dein Ziel. Ich koordiniere Entwicklung, Tests und Review.',
    plan: 'Weiter planen', debug: 'Fehler untersuchen', task: 'Aufgabe erstellen',
    prompts: ['Fasse den Projektstand zusammen und priorisiere die nächsten Schritte.', 'Hilf mir bei der Fehlersuche. Hier sind die Schritte und das tatsächliche Ergebnis.\n'],
    pin: 'Thema anheften', unpin: 'Thema lösen', newTopic: 'Neues Thema', open: 'Thema öffnen',
    merging: 'Zusammenführen', reviewing: 'Änderungen prüfen', running: 'Läuft',
    chars: 'Zeichen', prev: 'Vorherige Spalte', next: 'Nächste Spalte',
  },
  pt: {
    title: 'Ponha suas ideias em ação', subtitle: 'Descreva seu objetivo. Vou coordenar o desenvolvimento, os testes e a revisão.',
    plan: 'Planejar etapas', debug: 'Investigar erro', task: 'Criar tarefa',
    prompts: ['Resuma o andamento do projeto e priorize os próximos passos.', 'Ajude a encontrar a causa deste erro. Veja como reproduzi-lo e o resultado obtido.\n'],
    pin: 'Fixar tópico', unpin: 'Desafixar tópico', newTopic: 'Novo tópico', open: 'Abrir tópico',
    merging: 'Mesclando', reviewing: 'Revisando alterações', running: 'Em execução',
    chars: 'car.', prev: 'Coluna anterior', next: 'Próxima coluna',
  },
  ru: {
    title: 'Воплотите идею в жизнь', subtitle: 'Опишите цель. Я организую разработку, тестирование и проверку.',
    plan: 'Составить план', debug: 'Найти ошибку', task: 'Создать задачу',
    prompts: ['Подведи итоги работы над проектом и расставь приоритеты для следующих шагов.', 'Помоги найти причину ошибки. Шаги для воспроизведения и результат ниже.\n'],
    pin: 'Закрепить тему', unpin: 'Открепить тему', newTopic: 'Новая тема', open: 'Открыть тему',
    merging: 'Слияние', reviewing: 'Проверка изменений', running: 'В работе',
    chars: 'зн.', prev: 'Предыдущий столбец', next: 'Следующий столбец',
  },
  ar: {
    title: 'حوّل أفكارك إلى واقع', subtitle: 'صف هدفك وسأنسق التطوير والاختبار والمراجعة.',
    plan: 'خطط للخطوات التالية', debug: 'افحص المشكلة', task: 'أنشئ مهمة',
    prompts: ['لخّص تقدم المشروع ورتّب الخطوات التالية حسب الأولوية.', 'ساعدني في تحديد سبب المشكلة. إليك خطوات إعادة إنتاجها والنتيجة الفعلية.\n'],
    pin: 'تثبيت الموضوع', unpin: 'إلغاء التثبيت', newTopic: 'موضوع جديد', open: 'فتح الموضوع',
    merging: 'دمج', reviewing: 'مراجعة التغييرات', running: 'قيد التنفيذ',
    chars: 'حرف', prev: 'العمود السابق', next: 'العمود التالي',
  },
  tr: {
    title: 'Fikirlerini hayata geçir', subtitle: 'Hedefini açıkla. Geliştirme, test ve incelemeyi koordine edeyim.',
    plan: 'Sonraki adımlar', debug: 'Hatayı araştır', task: 'Görev oluştur',
    prompts: ['Projenin ilerleyişini özetle ve sonraki adımları öncelik sırasına koy.', 'Sorunun nedenini bulmama yardım et. İzlediğim adımlar ve sonuç aşağıda.\n'],
    pin: 'Konuyu sabitle', unpin: 'Sabitlemeyi kaldır', newTopic: 'Yeni konu', open: 'Konuyu aç',
    merging: 'Birleştiriliyor', reviewing: 'İnceleniyor', running: 'Çalışıyor',
    chars: 'karakter', prev: 'Önceki sütun', next: 'Sonraki sütun',
  },
}

export function workbenchCopy(locale = 'zh') {
  const tag = String(locale || 'zh').replaceAll('_', '-').toLowerCase()
  if (/^zh-(tw|hant|hk)(-|$)/.test(tag)) return copy['zh-TW']
  const base = tag.split('-')[0]
  return Object.hasOwn(copy, base) ? copy[base] : copy.en
}
