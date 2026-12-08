# GraphQL Stack — Modular Monolith

## متى تُستخدم بدل REST

| REST | GraphQL |
| --- | --- |
| CRUD بسيطة، endpoints محددة | بيانات متشعبة أو relations معقدة |
| Public API لأطراف خارجية | Client يحتاج data shaping مرن |
| File upload primary flow | Real-time subscriptions |
| Simple microservices | Single API يخدم Web + Mobile |

---

## Architecture — Modular Monolith

كل module يمتلك **GraphQL layer خاص به** — Schema يُجمَّع منهم في النهاية.

```tree
Src/
├── App.ts                           ← Hono app (mount GraphQL endpoint)
├── Server.ts                        ← Bootstrap
│
├── GraphQL/                         ← الـ core layer فقط
│   ├── Schema.ts                    ← buildSchema() — يجمع كل الـ modules
│   ├── Builder.ts                   ← SchemaBuilder instance (shared)
│   └── Context.ts                   ← TGraphQLContext type + CreateContext()
│
└── Modules/
    └── [ModuleName]/
        ├── Test/
        │   ├── E2E/
        │   ├── Integration/
        │   ├── Unit/
        │   └── Edge/
        ├── [Module].Routes.ts        ← REST routes (إن وجدت)
        ├── [Module].Controller.ts
        ├── [Module].Service.ts       ← Business logic (يستخدمه الـ resolver)
        ├── [Module].Schema.ts        ← Zod validation schemas
        ├── [Module].Events.ts
        ├── Models/
        │   └── [Entity].Model.ts     ← Drizzle schema
        └── GraphQL/                  ← GraphQL layer الخاص بالـ module
            ├── [Module].Types.ts     ← objectType + inputType definitions
            ├── [Module].Queries.ts   ← Query fields
            ├── [Module].Mutations.ts ← Mutation fields
            ├── [Module].Subscriptions.ts ← Subscription fields (إن وجدت)
            └── [Module].Loaders.ts   ← DataLoaders (per-request)
```

### مثال — Module Auth

```tree
Modules/
└── Auth/
    ├── Auth.Service.ts
    ├── Auth.Schema.ts
    ├── Models/
    │   ├── Users.Model.ts
    │   └── RefreshTokens.Model.ts
    └── GraphQL/
        ├── Auth.Types.ts         ← User type, AuthPayload type
        ├── Auth.Queries.ts       ← Me query
        ├── Auth.Mutations.ts     ← SignIn, SignUp, SignOut, RefreshToken
        └── Auth.Loaders.ts       ← UserByIdLoader
```

```tree
Modules/
└── Products/
    ├── Products.Service.ts
    ├── Products.Schema.ts
    ├── Models/
    │   ├── Products.Model.ts
    │   └── ProductTranslations.Model.ts
    └── GraphQL/
        ├── Products.Types.ts     ← Product type, ProductConnection type
        ├── Products.Queries.ts   ← GetProduct, ListProducts, SearchProducts
        ├── Products.Mutations.ts ← CreateProduct, UpdateProduct, DeleteProduct
        └── Products.Loaders.ts   ← ProductByIdLoader, ProductsByCategoryLoader
```

---

## Schema Assembly — GraphQL/Schema.ts

```typescript
/**
 * Schema.ts
 * Assembles the full GraphQL schema from all module GraphQL layers.
 * Import order does not matter — Pothos handles type resolution.
 */
import { Builder } from './Builder';

// كل module يُسجَّل نفسه عند الاستيراد
import '../Modules/Auth/GraphQL/Auth.Types';
import '../Modules/Auth/GraphQL/Auth.Queries';
import '../Modules/Auth/GraphQL/Auth.Mutations';

import '../Modules/Products/GraphQL/Products.Types';
import '../Modules/Products/GraphQL/Products.Queries';
import '../Modules/Products/GraphQL/Products.Mutations';

import '../Modules/Orders/GraphQL/Orders.Types';
import '../Modules/Orders/GraphQL/Orders.Queries';
import '../Modules/Orders/GraphQL/Orders.Mutations';
import '../Modules/Orders/GraphQL/Orders.Subscriptions';

export const Schema = Builder.toSchema();
```

---

## Builder — GraphQL/Builder.ts

```typescript
/**
 * Builder.ts
 * Single SchemaBuilder instance shared across all modules.
 * Context type is defined here — all resolvers inherit it.
 */
import SchemaBuilder from '@pothos/core';
import type { TGraphQLContext } from './Context';

export const Builder = new SchemaBuilder<{
  Context: TGraphQLContext;
}>({});

Builder.queryType({});
Builder.mutationType({});
Builder.subscriptionType({});
```

---

## Context — GraphQL/Context.ts

```typescript
export type TGraphQLContext = {
  UserId:   string | null;
  TenantId: string | null;
  UserRole: EUserRole | null;
  Locale:   string;
  DB:       TDrizzleClient;
  Loaders:  TDataLoaders;
};

export async function CreateContext(req: Request): Promise<TGraphQLContext> {
  const Token    = req.headers.get('Authorization')?.replace('Bearer ', '');
  const Payload  = Token ? await VerifyAccessToken(Token) : null;
  const TenantId = Payload?.TenantId ?? null;

  return {
    UserId:   Payload?.UserId ?? null,
    TenantId,
    UserRole: Payload?.Role   ?? null,
    Locale:   req.headers.get('Accept-Language') ?? 'en',
    DB:       Database,
    Loaders:  CreateLoaders(Database, TenantId),
  };
}
```

`TenantId` comes from the verified session only, never from arguments; loaders are created per request with it, so a batch can never read another tenant's rows (`Playbooks/backend/data/multi-tenancy.md`). Mount Yoga as in `Playbooks/backend/api/graphql-api.md`: `logging: false` and a `maskError` that logs only `PgCode` and the path, because Yoga's default logger prints raw error messages (a Drizzle error carries the SQL and bound values).

---

## Module Types — [Module].Types.ts

```typescript
/**
 * Auth.Types.ts
 * Pothos type definitions for the Auth module.
 * Imported by Schema.ts — registers types on the Builder automatically.
 */
import { Builder } from '@/Src/GraphQL/Builder';

Builder.objectType('User', {
  fields: (t) => ({
    Id:        t.exposeString('Id'),
    Name:      t.exposeString('Name'),
    Email:     t.exposeString('Email'),
    Role:      t.exposeString('Role'),
    CreatedAt: t.exposeString('CreatedAt'),
  }),
});

Builder.objectType('AuthPayload', {
  fields: (t) => ({
    AccessToken: t.exposeString('AccessToken'),
    User:        t.expose('User', { type: 'User' }),
  }),
});

// Input types في نفس الملف لأنها مرتبطة بالـ type
Builder.inputType('SignInInput', {
  fields: (t) => ({
    Email:    t.string({ required: true }),
    Password: t.string({ required: true }),
  }),
});
```

---

## Module Queries — [Module].Queries.ts

```typescript
/**
 * Auth.Queries.ts
 * Query field definitions for the Auth module.
 */
import { Builder } from '@/Src/GraphQL/Builder';
import { AuthService } from '../Auth.Service';

Builder.queryField('Me', (t) =>
  t.field({
    type:        'User',
    nullable:    true,
    description: 'Returns the authenticated user or null',
    resolve: (_, __, ctx) => {
      if (!ctx.UserId) return null;
      return AuthService.GetById(ctx.UserId);
    },
  })
);
```

---

## Module Mutations — [Module].Mutations.ts

```typescript
/**
 * Auth.Mutations.ts
 * Mutation field definitions for the Auth module.
 */
import { Builder } from '@/Src/GraphQL/Builder';
import { AuthService } from '../Auth.Service';

Builder.mutationField('SignIn', (t) =>
  t.field({
    type:  'AuthPayload',
    args:  { Input: t.arg({ type: 'SignInInput', required: true }) },
    resolve: async (_, { Input }, ctx) => {
      return AuthService.SignIn(Input, ctx.Locale);
    },
  })
);

Builder.mutationField('SignUp', (t) =>
  t.field({
    type:  'AuthPayload',
    args:  { Input: t.arg({ type: 'SignUpInput', required: true }) },
    resolve: async (_, { Input }, ctx) => {
      return AuthService.SignUp(Input, ctx.Locale);
    },
  })
);
```

---

## DataLoaders — [Module].Loaders.ts

```typescript
import DataLoader from 'dataloader';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

export function CreateProductLoaders(DB: TDrizzleClient, TenantId: string | null) {
  const Scoped = (Extra: SQL) => (TenantId ? and(eq(ProductsTable.TenantId, TenantId), Extra) : sql`false`);
  return {
    ById: new DataLoader(async (Ids: readonly string[]) => {
      const Products = await DB.select().from(ProductsTable).where(Scoped(inArray(ProductsTable.Id, [...Ids])));
      const ById = new Map(Products.map((P) => [P.Id, P]));
      return Ids.map((Id) => ById.get(Id) ?? null);
    }, { maxBatchSize: 500 }),

    ByCategoryId: new DataLoader(async (CategoryIds: readonly string[]) => {
      const Products = await DB.select().from(ProductsTable).where(Scoped(inArray(ProductsTable.CategoryId, [...CategoryIds])));
      return CategoryIds.map((Id) => Products.filter((P) => P.CategoryId === Id));
    }, { maxBatchSize: 500 }),
  };
}
```

```typescript
// استخدام في resolver
Builder.objectField('Category', 'Products', (t) =>
  t.field({
    type:    ['Product'],
    resolve: (Category, _, ctx) =>
      ctx.Loaders.Products.ByCategoryId.load(Category.Id),  // ← DataLoader
  })
);
```

---

## Subscriptions — [Module].Subscriptions.ts

```typescript
import { Builder } from '@/Src/GraphQL/Builder';
import { pubsub } from '@/Src/Core/EventBus/PubSub';

Builder.subscriptionField('OnOrderStatusChanged', (t) =>
  t.field({
    type:    'Order',
    args:    { OrderId: t.arg.string({ required: true }) },
    subscribe: async (_, { OrderId }, ctx) => {
      if (!ctx.UserId || !ctx.TenantId) throw new GraphQLError('Sign in required', { extensions: { code: 'AUTH_REQUIRED' } });
      const Order = await ctx.Loaders.Orders.ById.load(OrderId);
      if (!Order) throw new GraphQLError('Order not found', { extensions: { code: 'ORDER_NOT_FOUND' } });
      return pubsub.subscribe(`order:${ctx.TenantId}:${OrderId}`);
    },
    resolve: (Payload) => Payload,
  })
);
```

The order is loaded through the tenant-scoped loader before subscribing, so another tenant's id gets `ORDER_NOT_FOUND` and the topic carries the tenant.

---

## Error Handling

```typescript
throw new GraphQLError('Validation failed', {
  extensions: {
    code:    'VALIDATION_FAILED',
    details: [{ Field: 'ProductId', Code: 'invalid_format' }],
  },
});
```

Codes are the ones of `Playbooks/backend/api/error-format.md`: `AUTH_REQUIRED` (no or expired token), `FORBIDDEN` (signed in, no permission), `<ENTITY>_NOT_FOUND` (missing or another tenant's), `VALIDATION_FAILED` with `details: [{ Field, Code }]`, and `INTERNAL_ERROR` for anything unexpected (masked, details never sent to the client).

With GraphQL Yoga as the server (`Playbooks/backend/api/graphql-api.md`), pass `logging: false` or the project logger and a `maskError` that logs only `PgCode` and the error name: Yoga's default logger prints the unmasked resolver error, SQL and parameters included.

---

## Naming في GraphQL Schema

| النوع | الـ Convention | مثال |
| --- | --- | --- |
| Object Types | PascalCase | `User`, `OrderItem` |
| Fields | PascalCase | `CreatedAt`, `UserId` |
| Queries | PascalCase | `GetProduct`, `ListOrders` |
| Mutations | PascalCase verb | `CreateOrder`, `UpdateUser` |
| Subscriptions | `On` + PascalCase | `OnNewMessage`, `OnOrderStatusChanged` |
| Input types | PascalCase + `Input` | `CreateOrderInput` |
| Enums | `E` + PascalCase | `EOrderStatus` |
| Connections | PascalCase + `Connection` | `ProductConnection` |

---

## Client Side — Apollo Client (Next.js)

### Codegen — MANDATORY

```bash
# بعد أي تعديل على .graphql files
NEXT_PUBLIC_GRAPHQL_URL="" bun run codegen
```

```typescript
// ✅ Generated types دائماً
import { useGetProductQuery } from '@/Lib/GraphQL/Generated';

// ❌ ممنوع — manual types لـ GraphQL responses
type ProductResponse = { data: { Product: { Id: string } } };
```

### .graphql Files — Operation per File

```graphql
# Queries/GetProduct.graphql
query GetProduct($Id: String!) {
  Product(Id: $Id) {
    Id
    Slug
    Translations { Locale Title Description }
    Category { Id Name }
  }
}

# Mutations/AddToCart.graphql
mutation AddToCart($Input: AddToCartInput!) {
  AddToCart(Input: $Input) {
    Id
    Items { ProductId Quantity Price }
  }
}
```

### Cache Updates بعد Mutation

```typescript
const [CreateProduct] = useCreateProductMutation({
  update(cache, { data }) {
    cache.modify({
      fields: {
        Products(Existing = []) {
          const NewRef = cache.writeFragment({
            data: data?.CreateProduct,
            fragment: ProductFragment,
          });
          return [...Existing, NewRef];
        },
      },
    });
  },
});
```

---

## Code Quality — Checklist

```txt
[ ] كل module له مجلد GraphQL/ خاص به
[ ] Schema.ts يستورد من كل الـ modules — لا type definitions فيه
[ ] Builder.ts instance واحد shared — لا تُنشئ builder في كل module
[ ] Context ينشئ DataLoaders fresh لكل request
[ ] DataLoader لكل relation field (منع N+1)
[ ] DataLoaders في Loaders.ts — لا في الـ resolver مباشرة
[ ] GraphQLError مع extensions.code موحد لكل error
[ ] لا internal errors تظهر للـ client في production
[ ] Auth في resolver — لا manual check في Service
[ ] Cursor-based pagination لا offset-based
[ ] Subscriptions عبر WebSocket (graphql-ws)
[ ] Codegen بعد كل تعديل على .graphql files
[ ] Generated.ts types فقط — لا manual GraphQL types
[ ] كل operation في .graphql file مستقل
[ ] Naming: Queries (Get/List), Mutations (verb), Subscriptions (On)
```

---

## Configuration and settings

- Runtime settings live in the backend's `SystemSettings` table (`Stacks/Database.md` §1). The frontend reads the **public subset** from the backend's settings endpoint and never holds a key, a token or a business rule.
- Expose settings through a `publicSettings` query (public subset only) and an admin-only `updateSetting` mutation that validates against the registry; secrets are write-only and never resolvable.
