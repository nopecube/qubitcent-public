# Qubitcent ile ilk deneme

> Translation pending payment terminology review. [English reference](../../README.md).

[Diller](README.md) · [İngilizce kaynak](../../README.md)

Qubitcent, aynı ödemede iki kuantum sonrası imzayı denetleyen MIT lisanslı bir araştırma projesidir. Yerel ağ yalnızca sentetik bakiyeler kullanır. Herkese açık test ağı hazırlık aşamasında. Ana ağ açılmadı. Test birimlerinin maddi değeri yoktur. Para göndermeyin ve gerçek anahtar kullanmayın.

[Bitcointalk’taki İngilizce Qubitcent başlığında fikirlerinizi paylaşın](https://bitcointalk.org/index.php?topic=5602770.0). Konu herkese açık. Özel bilgilerinizi ve güvenlik bildirimlerinizi foruma yazmayın.

## Yerel kurulum

Node.js 24 ve paketle birlikte gelen OpenSSL 3.5 ile temiz bir depo kopyasında çalıştırın.

```sh
npm ci
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

İkinci terminalde `npm run web:dev` çalıştırıp gösterilen yerel adresi açın. Dil menüsünden Türkçe’yi seçin. İlk iki yerel RPC adresi `http://127.0.0.1:26657` ve `http://127.0.0.1:26667`. İki sunucuda da ağ kimliğini ve aynı yükseklikteki blok başlığını karşılaştırın. Bu iki süreç tek bilgisayardadır. Gerçek dağıtımda bağımsız işletmeciler gerekir. Ağın ilk kurulumunda üretilen düz metin anahtar dosyalarını paylaşmayın. Cüzdanda şifreli yedeklerin ikisini de yeniden açarak doğrulayın.

Gözlemci oy kullanmaz. Eşit ağırlıklı 64 doğrulayıcı için aynı bloğa 43 oy gerekir. Kurucuya ek oy tanınmaz. [Yayın ölçütlerini](../launch.md) inceleyin. Güvenlik bildirimlerini [özel kanaldan](../../SECURITY.md) iletin.
