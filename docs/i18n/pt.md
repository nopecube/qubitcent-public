# Qubitcent v0.1 em português

> Translation pending payment terminology review. [English reference](../../README.md).

[Outros idiomas](README.md) · [Documentação principal em inglês](../../README.md)

O Qubitcent é uma implementação de referência em TypeScript de um protocolo de pagamento com duas assinaturas pós-quânticas. Cada pagamento exige as assinaturas ML-DSA-65 e SLH-DSA-SHA2-192s. A segurança do software, o armazenamento das chaves e a privacidade das comunicações precisam de avaliações separadas.

[Compartilhe suas ideias sobre o Qubitcent no Bitcointalk](https://bitcointalk.org/index.php?topic=5602770.0) em inglês. A discussão é pública. Não publique dados privados nem relatos de problemas de segurança.

## Estado do projeto

- **Disponível agora** — uma rede local de pesquisa com quatro validadores e saldos simulados.
- **Em preparação** — a rede pública de testes. Antes de abrir o acesso, publicaremos o arquivo de gênese de teste, os pontos de acesso independentes e as regras para reiniciar a rede.
- **Em espera** — a rede principal. O lançamento exige operadores independentes, uma distribuição inicial assinada, exercícios de recuperação e uma análise externa.

Não há venda pública. As unidades tQC não têm valor monetário. Nunca use dinheiro real ou chaves de produção nestes testes. Não compartilhe suas chaves privadas nem seus dados de recuperação.

## Início rápido no seu computador

Use uma cópia nova do repositório, Node.js 24 e OpenSSL 3.5. Execute estes comandos na raiz do repositório.

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

Em outro terminal, no mesmo diretório, execute `npm run web:dev` e abra o endereço local indicado. Para encerrar os processos, use `Ctrl+C` em cada terminal. Os arquivos em `devnet/wallets/` contêm chaves de teste sem criptografia. Nunca publique ou reutilize essas chaves.

## Como interpretar os resultados

Para confirmar um bloco em definitivo, os validadores que assinam o mesmo bloco precisam representar mais de dois terços do poder de voto total. Com 64 validadores de mesmo peso, são necessários 43 votos. Um operador pode controlar várias chaves.

Realizamos dois testes locais em um Mac com 64 processos de validação. Cada teste confirmou 32 transações e verificou a correspondência de 640 registros de blocos em dez alturas. Os resultados não comprovam a independência dos operadores nem preveem o desempenho de uma rede pública.

## Documentação em inglês

[Protocolo](../../PROTOCOL.md) · [Observador com acesso de leitura](../observer.md) · [Segurança da rede](../network-security.md) · [Critérios de lançamento](../genesis-mainnet.md) · [Relato confidencial de problemas de segurança](../../SECURITY.md)
