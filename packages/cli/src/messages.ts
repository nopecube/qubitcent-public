/** CLI presentation only. Commands, JSON records and diagnostic strings stay stable. */
interface Messages {
  usage: string;
  guide: string;
  initialized: string;
  benchmark: string;
  written: string;
  checked: string;
}

export const messages = {
  'en': {
    usage: 'Usage',
    guide: 'Use test funds and test keys only on the local devnet. Check the vectors, then initialize and start four validators.',
    initialized: 'local devnet initialized in {path}',
    benchmark: 'benchmark written to {path}',
    written: 'vectors written to {path}',
    checked: 'vectors ok: {path}',
  },
  'es': {
    usage: 'Uso',
    guide: 'En la red local usa solo fondos y claves de prueba. Comprueba los vectores, inicializa la red e inicia los cuatro validadores.',
    initialized: 'Red local inicializada en {path}',
    benchmark: 'Resultados guardados en {path}',
    written: 'Vectores guardados en {path}',
    checked: 'Vectores verificados en {path}',
  },
  'fr': {
    usage: 'Utilisation',
    guide: 'Sur le réseau local, utilisez uniquement des fonds et des clés de test. Vérifiez les vecteurs, initialisez le réseau puis démarrez les quatre validateurs.',
    initialized: 'Réseau local initialisé dans {path}',
    benchmark: 'Mesures enregistrées dans {path}',
    written: 'Vecteurs enregistrés dans {path}',
    checked: 'Vecteurs vérifiés dans {path}',
  },
  'de': {
    usage: 'Aufruf',
    guide: 'Verwenden Sie im lokalen Netz nur Testguthaben und Testschlüssel. Prüfen Sie die Testvektoren, richten Sie das Netz ein und starten Sie die vier Validatoren.',
    initialized: 'Lokales Netz in {path} eingerichtet',
    benchmark: 'Messwerte in {path} gespeichert',
    written: 'Testvektoren in {path} gespeichert',
    checked: 'Testvektoren in {path} geprüft',
  },
  'pt': {
    usage: 'Uso',
    guide: 'Use apenas saldo e chaves de teste na rede local. Verifique os vetores, inicialize a rede e inicie os quatro validadores.',
    initialized: 'Rede local inicializada em {path}',
    benchmark: 'Medições salvas em {path}',
    written: 'Vetores salvos em {path}',
    checked: 'Vetores verificados em {path}',
  },
  'ru': {
    usage: 'Использование',
    guide: 'В локальной сети используйте только тестовые средства и ключи. Проверьте векторы, создайте сеть и запустите четыре валидатора.',
    initialized: 'Локальная сеть создана в {path}',
    benchmark: 'Результаты записаны в {path}',
    written: 'Векторы записаны в {path}',
    checked: 'Векторы проверены в {path}',
  },
  'ar': {
    usage: 'طريقة الاستخدام',
    guide: 'استخدم أرصدة ومفاتيح اختبار فقط على الشبكة المحلية. افحص متجهات الاختبار، ثم جهّز الشبكة وشغّل المدقّقين الأربعة.',
    initialized: 'تم إعداد الشبكة المحلية في {path}',
    benchmark: 'حُفظت نتائج القياس في {path}',
    written: 'حُفظت متجهات الاختبار في {path}',
    checked: 'تم التحقّق من متجهات الاختبار في {path}',
  },
  'hi': {
    usage: 'उपयोग',
    guide: 'स्थानीय नेटवर्क पर केवल परीक्षण राशि और परीक्षण कुंजियों का उपयोग करें। पहले टेस्ट वेक्टर जाँचें, फिर नेटवर्क तैयार करके चारों वैलिडेटर शुरू करें।',
    initialized: 'स्थानीय नेटवर्क {path} में तैयार है',
    benchmark: 'बेंचमार्क के नतीजे {path} में सहेजे गए',
    written: 'टेस्ट वेक्टर {path} में सहेजे गए',
    checked: '{path} के टेस्ट वेक्टर सत्यापित हुए',
  },
  'zh-Hans': {
    usage: '用法',
    guide: '本地开发网络仅限使用测试资金和测试密钥。先检查测试向量，再初始化网络并启动四个验证节点。',
    initialized: '已在 {path} 初始化本地开发网络',
    benchmark: '基准测试结果已写入 {path}',
    written: '测试向量已写入 {path}',
    checked: '{path} 中的测试向量已通过验证',
  },
  'ja': {
    usage: '使い方',
    guide: 'ローカル開発ネットワークではテスト用の資金と鍵だけを使ってください。テストベクトルを検証し、ネットワークを初期化してから、4 つのバリデーターを起動します。',
    initialized: '{path} にローカル開発ネットワークを初期化しました',
    benchmark: 'ベンチマーク結果を {path} に保存しました',
    written: 'テストベクトルを {path} に保存しました',
    checked: '{path} のテストベクトルを検証しました',
  },
  'ko': {
    usage: '사용법',
    guide: '로컬 개발망에서는 테스트용 자금과 키만 사용하세요. 테스트 벡터를 검증한 후 네트워크를 초기화하고 검증자 네 개를 실행하세요.',
    initialized: '{path}에 로컬 개발망을 초기화했습니다',
    benchmark: '{path}에 벤치마크 결과를 저장했습니다',
    written: '{path}에 테스트 벡터를 저장했습니다',
    checked: '{path}의 테스트 벡터를 검증했습니다',
  },
  'id': {
    usage: 'Penggunaan',
    guide: 'Gunakan hanya dana dan kunci uji di jaringan lokal. Periksa vektor uji, lalu siapkan jaringan dan jalankan empat validator.',
    initialized: 'Jaringan lokal disiapkan di {path}',
    benchmark: 'Hasil tolok ukur disimpan di {path}',
    written: 'Vektor uji disimpan di {path}',
    checked: 'Vektor uji di {path} telah diverifikasi',
  },
  'tr': {
    usage: 'Kullanım',
    guide: 'Yerel geliştirme ağında yalnızca test bakiyesi ve test anahtarları kullanın. Önce test vektörlerini doğrulayın, ardından ağı kurup dört doğrulayıcıyı başlatın.',
    initialized: 'Yerel geliştirme ağı {path} dizininde oluşturuldu',
    benchmark: 'Ölçüm sonuçları {path} konumuna yazıldı',
    written: 'Test vektörleri {path} konumuna yazıldı',
    checked: '{path} konumundaki test vektörleri doğrulandı',
  },
} satisfies Record<string, Messages>;

export type Locale = keyof typeof messages;

export function isLocale(value: string | undefined): value is Locale {
  return value !== undefined && Object.hasOwn(messages, value);
}

export function usageText(locale: Locale): string {
  const command = 'main.ts [--lang <locale>]';
  return [
    messages[locale].usage,
    `  ${command} --help`,
    `  ${command} vectors <gen|check> [--dir <directory>]`,
    `  ${command} devnet init [--dir <directory>] [--validators 4] [--base-port <port>] [--batch-transfers 1]`,
    `  ${command} devnet start [--dir <directory>]`,
    `  ${command} bench [--iterations <count>] [--out <new-json-file>]`,
    `  --lang <locale>  ${Object.keys(messages).join(' ')}`,
  ].join('\n');
}

export function helpText(locale: Locale): string {
  const command = 'node packages/cli/src/main.ts --lang ' + locale;
  return [
    usageText(locale),
    '',
    messages[locale].guide,
    `  ${command} vectors check`,
    `  ${command} devnet init`,
    `  ${command} devnet start`,
  ].join('\n');
}

export function pathMessage(template: string, path: string): string {
  return template.replace('{path}', () => path);
}
