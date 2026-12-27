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
- El acceso remoto está restringido a pruebas de operador. El Worker valida el formato y exige un token de operador independiente antes de llamar al proveedor. Si falta el hash de acceso o se desactiva el proveedor, las consultas autorizadas fallan con 503. Las consultas válidas sin autorización reciben 401 cuando está configurado el control de acceso. Antes de distribuir la función en móviles, habilitar autenticación por instalación y confirmar las condiciones de privacidad y facturación. Los [límites de Cloudflare](https://developers.cloudflare.com/workers/platform/pricing/) y la facturación de Agnes son independientes.

### Despliegue manual

```sh
npm ci
npm run typecheck
npm test
npm run dry-run
npx wrangler whoami
npm run deploy
```

El despliegue publica el código local. Subir un commit a GitHub no actualiza el Worker automáticamente. Para probar desde la máquina autorizada, ejecutar el siguiente comando con Node 24. Envía solo las tres etiquetas sintéticas de la muestra HTTP y consume un intento real si el servicio está activo.

```sh
node scripts/check-review.ts
```

### Secretos y rotación

- `AGNES_API_KEY` es un [secreto de Cloudflare](https://developers.cloudflare.com/workers/configuration/secrets/). Para rotarlo usar `npx wrangler secret put AGNES_API_KEY` e introducir el nuevo valor en el diálogo privado. Comprobar el servicio y revocar la clave anterior en Agnes. Para deshabilitar el proveedor, retirar el secreto con `npx wrangler secret delete AGNES_API_KEY`. Mantener cualquier copia local de `.env` protegida y fuera de Git.
- El token local de operador va en `.env.review`, con permisos 0600, bajo el nombre `ANTINEX_REVIEW_TOKEN`. Para rotarlo, generar 32 bytes aleatorios con un generador seguro y escribirlos en hexadecimal minúsculo. Configurar `REVIEW_TOKEN_SHA256` mediante `npx wrangler secret put REVIEW_TOKEN_SHA256` con el SHA-256 en hexadecimal del texto del token sin salto de línea. El Worker recibe el token como Bearer y verifica su hash. Al actualizar el hash se invalida el token anterior.
- No copiar ninguno de estos valores a la app, GitHub, capturas, telemetría ni mensajes. La aplicación móvil conserva su funcionamiento local y no utiliza la credencial de operador.

### Contratos y desarrollo

`contracts/` incluye una copia versionada de los dos archivos de `shared/contracts/` de la app. Al modificar el contrato v1 ejecutar `./scripts/check-contracts.sh` en el repositorio de la app con este clon en su carpeta local `backend/`. Mantener compatibilidad con clientes ya distribuidos. `npm run dev` ejecuta Wrangler localmente. `npm start` conserva el servidor Node de desarrollo en `127.0.0.1:8080` y requiere la variable de entorno privada `AGNES_API_KEY`. Para probar sin conexión al proveedor usar `node test/fixture.ts`.
