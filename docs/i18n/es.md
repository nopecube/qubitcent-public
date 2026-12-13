# Qubitcent v0.1 en español

> Translation pending payment terminology review. [English reference](../../README.md).

[Otros idiomas](README.md) · [Documentación principal en inglés](../../README.md)

Qubitcent es una implementación de referencia en TypeScript de un protocolo de pago con dos firmas poscuánticas. Cada pago requiere tanto ML-DSA-65 como SLH-DSA-SHA2-192s. La seguridad del software, el almacenamiento de claves y la privacidad de las comunicaciones requieren evaluaciones separadas.

[Comparte tus ideas sobre Qubitcent en Bitcointalk](https://bitcointalk.org/index.php?topic=5602770.0) (en inglés). El debate es público. No publiques datos privados ni informes de seguridad.

## Estado del proyecto

- **Disponible ahora** — una red local de investigación con cuatro validadores y saldos simulados.
- **En preparación** — la red de prueba pública. Antes de abrir el acceso publicaremos el archivo génesis de prueba, los puntos de acceso independientes y la política de reinicio.
- **En espera** — la red principal. El lanzamiento exige operadores independientes, una asignación inicial firmada, simulacros de recuperación y una revisión externa.

No hay venta pública. Las unidades tQC no tienen valor monetario. Nunca uses fondos reales ni claves de producción para estas pruebas. No compartas tus claves privadas ni tus datos de recuperación.

## Inicio local

Usa una copia nueva del repositorio, Node.js 24 y OpenSSL 3.5. Ejecuta estos comandos desde el directorio raíz del repositorio.

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

En otra terminal, desde el mismo directorio, ejecuta `npm run web:dev` y abre la dirección local que aparece. Para detener los procesos, pulsa `Ctrl+C` en cada terminal. Los archivos de `devnet/wallets/` contienen claves de prueba sin cifrar. Nunca las publiques ni las reutilices.

## Cómo interpretar los resultados

Para confirmar un bloque de forma definitiva, deben firmarlo validadores que representen más de dos tercios del poder de voto total. Con 64 validadores de igual peso hacen falta 43 votos. Un operador puede controlar varias claves.

En dos pruebas locales en un Mac con 64 procesos de validación, cada prueba confirmó 32 transacciones y comparó 640 registros de bloques coincidentes en diez alturas. Estos resultados no demuestran independencia entre operadores ni predicen el rendimiento de una red pública.

## Documentación en inglés

[Protocolo](../../PROTOCOL.md) · [Observador de solo lectura](../observer.md) · [Seguridad de la red](../network-security.md) · [Criterios de lanzamiento](../genesis-mainnet.md) · [Informar de un problema de seguridad en privado](../../SECURITY.md)
