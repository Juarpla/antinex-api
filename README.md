# Segunda opinión de Antinex · H7

La app lleva únicamente el dominio público del servicio. En un caso, el usuario puede revisar tres etiquetas y confirmar un envío. El servidor construye la consulta a [Agnes 3.0 Flash](https://www.agnes-ai.com/en/docs/agnes-30-flash) y devuelve dos códigos. El móvil los traduce localmente. La opinión es orientativa, no comprueba el original ni reemplaza el hallazgo local.

## Desarrollo sin credenciales

Desde la raíz de este repositorio, con Node 24 actualizado, ejecuta lo siguiente.

```sh
npm ci
npm run typecheck
npm test
node test/fixture.ts
```

Las pruebas abren puertos efímeros en loopback. La última orden inicia el servicio de prueba en `127.0.0.1:18707` con el transporte hacia Agnes simulado. No consume cuota. Acepta un argumento opcional con la ruta a un archivo de control que contenga `ok`, `timeout`, `invalid` o `error`. Solo el servidor de prueba escribe el contador y el estado HTTP por intento.

## Contrato

- `POST /v1/case-review` acepta hasta 256 bytes de JSON. El servidor reconstruye el objeto a partir del [catálogo cerrado](contracts/review.json) y genera su propia instrucción fija. Los 23 motivos producen 22 resúmenes distintos. Dos motivos de audio sin análisis tienen la misma representación.
- El único contenido variable del caso es la categoría, la señal y la calidad de la muestra. No se admite texto libre, remitente, enlace, audio, identificador, idioma, marca temporal ni información de la bóveda. Las cabeceras del teléfono nunca se reenvían a Agnes.
- La respuesta a la app contiene exclusivamente `assessment` y `action`, validados en ambos extremos según [las opciones permitidas](contracts/opinion.ts). Los errores solo devuelven `{}`. Un 429 indica límite de uso, un 502 indica un fallo del proveedor o respuesta inválida y un 504 indica que se agotó el tiempo.
- El servidor Node de desarrollo limita cada proceso a cuatro consultas simultáneas, 60 por minuto y seis por dirección del par TCP por minuto en ventanas fijas. Solo mantiene contadores en memoria, que borra cada minuto. Hay 8 segundos de espera para Agnes y 12 en el dispositivo. No hay almacenamiento de casos, caché de respuestas ni reintentos programados. Cerrar el caso cancela la espera. No puede retirar datos que ya se hayan transmitido.
- El servicio que recibe la conexión ve la IP de origen. El proveedor recibe una petición desde el servidor. Las etiquetas pueden revelar el tipo de incidente. Antes de activar el servicio, confirmar las condiciones de la cuenta y la [política de privacidad de Agnes](https://www.agnes-ai.com/en/docs/privacy-policy), incluida la conservación de datos. Deshabilitar registros de acceso con IP, trazas de cuerpos, cabeceras y errores sin filtrar también en la infraestructura.

## Cloudflare Workers

El despliegue de referencia atiende `POST https://antinex-api.juarpla.workers.dev/v1/case-review`. La [app](https://github.com/Juarpla/antinex-app) se distribuye por separado. El Worker valida el mismo contrato que el servidor Node de desarrollo. El identificador del caso y la IP no forman parte del mensaje enviado a Agnes.

- Un [límite por ubicación](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) permite aproximadamente seis intentos por IP y minuto. Las redes compartidas pueden agrupar a varias personas.
- Un único [Durable Object con SQLite](https://developers.cloudflare.com/durable-objects/platform/pricing/) reserva cada intento antes de llamar al proveedor. El registro persistente contiene únicamente día, minuto y dos contadores. El máximo inicial de la beta es de 100 intentos por día UTC, 60 por minuto y cuatro llamadas simultáneas. Modificar `AGNES_DAILY_LIMIT` en `wrangler.jsonc` para cambiar el tope diario. Un valor cero bloquea las consultas.
- Sin secreto el Worker devuelve 503 para una consulta válida. No hay autenticación por instalación. Cualquiera podría agotar la cuota si se activa la clave. Antes de activarla para usuarios reales, habilitar control de acceso, confirmar las condiciones de privacidad y fijar un presupuesto en el proveedor. Los [límites de Cloudflare](https://developers.cloudflare.com/workers/platform/pricing/) y la facturación de Agnes son independientes.

### Despliegue manual

```sh
npm ci
npm run typecheck
npm test
npm run dry-run
npx wrangler whoami
npm run deploy
```

El despliegue publica el código local. Subir un commit a GitHub no actualiza el Worker automáticamente. Para comprobar el servicio sin activar Agnes, ejecutar la llamada siguiente mientras falte la clave. Con una clave activa esta llamada consume un intento.

```sh
curl -i --max-time 12 -H 'Content-Type: application/json' \
  --data '{"category":"link","signal":"unencrypted","quality":"structure"}' \
  https://antinex-api.juarpla.workers.dev/v1/case-review
```

### Activación y rotación

Con la cuenta correcta de Cloudflare, ejecutar `npx wrangler secret put AGNES_API_KEY` desde la raíz de esta API e introducir el valor en el diálogo privado de Wrangler. También se puede usar el [panel de secretos](https://developers.cloudflare.com/workers/configuration/secrets/). Mantener la clave fuera de Git, del chat, de las variables públicas del Worker y de las compilaciones móviles. Para rotar, reemplazar el secreto, probar y revocar la antigua clave. Para desactivar, usar `npx wrangler secret delete AGNES_API_KEY` y revocar la clave en el proveedor.

### Contratos y desarrollo

`contracts/` incluye una copia versionada de los dos archivos de `shared/contracts/` de la app. Al modificar el contrato v1 ejecutar `./scripts/check-contracts.sh` en el repositorio de la app con este clon en su carpeta local `backend/`. Mantener compatibilidad con clientes ya distribuidos. `npm run dev` ejecuta Wrangler localmente. `npm start` conserva el servidor Node de desarrollo en `127.0.0.1:8080` y requiere la variable de entorno privada `AGNES_API_KEY`. Para probar sin conexión al proveedor usar `node test/fixture.ts`.
