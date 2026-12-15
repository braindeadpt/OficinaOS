import type { RoleType } from "@shared/constants";
import { Role } from "@shared/constants";
import { lazy, Suspense, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, Route, Routes } from "react-router";
import CommandPalette from "@/components/modules/command-palette";
import DashboardLayout from "@/components/modules/dashboard-layout";
import DemoBanner from "@/components/modules/demo-banner";
import NotFoundContent from "@/components/modules/not-found-content";
import ProtectedRoute, {
  RequirePermission,
} from "@/components/modules/protected-route";
import { ChunkErrorBoundary } from "@/components/ui/chunk-error-boundary";
import { useCan } from "@/hooks/use-can";
import { useShopMode } from "@/hooks/use-shop-mode";
import { useAuthStore } from "@/stores/auth";

const AiAnalystPage = lazy(() => import("@/pages/ai-analyst"));
const AiAnalystLayout = lazy(() => import("@/pages/ai-analyst/layout"));
const AiMemoriesPage = lazy(() => import("@/pages/ai-analyst/memories/page"));
const ChangePasswordPage = lazy(() => import("@/pages/auth/change-password"));
const HelpPage = lazy(() => import("@/pages/help"));
const LoginPage = lazy(() => import("@/pages/auth/login"));
const ResetPasswordPage = lazy(() => import("@/pages/auth/reset-password"));
const SetupPage = lazy(() => import("@/pages/auth/setup"));
const CustomersPage = lazy(() => import("@/pages/customers"));
const CustomerDetailPage = lazy(() => import("@/pages/customers/detail"));
const DashboardPage = lazy(() => import("@/pages/dashboard"));
const FrontDeskPage = lazy(() => import("@/pages/dashboard/front-desk"));
const TechnicianDashboardPage = lazy(
  () => import("@/pages/dashboard/technician")
);
const ReturnsListPage = lazy(() => import("@/pages/returns"));
const ReturnDetailPage = lazy(() => import("@/pages/returns/detail"));
const TradeInsPage = lazy(() => import("@/pages/trade-ins"));
const LoanersPage = lazy(() => import("@/pages/loaners"));
const PartRequestsPage = lazy(() => import("@/pages/part-requests"));
const MarketPricesPage = lazy(() => import("@/pages/market-prices"));
const InboxPage = lazy(() => import("@/pages/inbox"));
const JobsPage = lazy(() => import("@/pages/jobs"));
const PurchaseOrdersPage = lazy(() => import("@/pages/purchase-orders"));
const BusinessPage = lazy(() => import("@/pages/business"));
const TasksPage = lazy(() => import("@/pages/tasks"));
const JobDetailPage = lazy(() => import("@/pages/jobs/detail"));
const NotificationsPage = lazy(() => import("@/pages/notifications"));
const PartsCatalogPage = lazy(() => import("@/pages/parts"));
const PontoPage = lazy(() => import("@/pages/ponto"));
const PontoInfoPage = lazy(() => import("@/pages/ponto/info"));
const PontoQrPage = lazy(() => import("@/pages/ponto/qr"));
const PosPage = lazy(() => import("@/pages/pos"));
const SalesPage = lazy(() => import("@/pages/sales"));
const SaleDetailPage = lazy(() => import("@/pages/sales/detail"));
const PreCheckPage = lazy(() => import("@/pages/pre-check"));
const ProfilePage = lazy(() => import("@/pages/profile"));
const RepairsPage = lazy(() => import("@/pages/repairs"));
const ReportsPage = lazy(() => import("@/pages/reports"));
const RequestsPage = lazy(() => import("@/pages/requests"));
const SettingsPage = lazy(() => import("@/pages/settings"));
const SignPage = lazy(() => import("@/pages/sign"));
const SupplierRmasPage = lazy(() => import("@/pages/rmas"));
const SuppliersPage = lazy(() => import("@/pages/suppliers"));
const SupplierInvoicesPage = lazy(() => import("@/pages/supplier-invoices"));
const SupplierInvoiceDetailPage = lazy(
  () => import("@/pages/supplier-invoices/detail")
);
const SupplierDetailPage = lazy(() => import("@/pages/suppliers/detail"));
const TrackingPage = lazy(() => import("@/pages/tracking"));

const DASHBOARD_LAZY_MAP: Record<
  RoleType,
  React.LazyExoticComponent<() => React.JSX.Element>
> = {
  [Role.OWNER]: DashboardPage,
  [Role.TECHNICIAN]: TechnicianDashboardPage,
  [Role.FRONT_DESK]: FrontDeskPage,
};

function NotFoundPage() {
  return (
    <DashboardLayout>
      <NotFoundContent />
    </DashboardLayout>
  );
}

function PageSkeleton() {
  const { t } = useTranslation();
  return (
    <div
      aria-busy="true"
      aria-label={t("loading")}
      className="m-4 h-96 animate-pulse rounded-xl bg-surface-container-low"
      role="status"
    />
  );
}

function HomePage({
  dashboard: DashboardComponent,
}: {
  dashboard: React.LazyExoticComponent<() => React.JSX.Element>;
}) {
  const { isLoading, isPontoOnly } = useShopMode();
  const canViewPonto = useCan({ reports: ["viewShop"] });
  if (isLoading) {
    return (
      <DashboardLayout>
        <PageSkeleton />
      </DashboardLayout>
    );
  }
  if (isPontoOnly && !canViewPonto) {
    return <Navigate replace to="/profile" />;
  }
  return (
    <DashboardLayout>
      {isPontoOnly ? <PontoPage /> : <DashboardComponent />}
    </DashboardLayout>
  );
}

export default function App() {
  const role = useAuthStore((s) => s.role);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const checkSession = useAuthStore((s) => s.checkSession);

  useEffect(() => {
    checkSession();
  }, [checkSession]);

  const DashboardComponent = DASHBOARD_LAZY_MAP[role] ?? DashboardPage;

  return (
    <ChunkErrorBoundary>
      {/* Public demo: fixed banner + in-flow spacer on every page. */}
      <DemoBanner />
      {/* Outside Suspense and outside any layout: the palette has to survive
          route changes and lazy chunk loading, and open from every screen. */}
      {isAuthenticated && <CommandPalette />}
      <Suspense fallback={<PageSkeleton />}>
        <Routes>
          <Route element={<LoginPage />} path="/login" />
          <Route element={<SetupPage />} path="/setup" />
          <Route element={<ResetPasswordPage />} path="/reset-password" />
          <Route element={<ProtectedRoute requireMustChangePassword={false} />}>
            <Route element={<ChangePasswordPage />} path="/change-password" />
          </Route>
          <Route element={<ProtectedRoute />}>
            <Route
              element={<HomePage dashboard={DashboardComponent} />}
              path="/"
            />
            <Route
              element={
                <DashboardLayout>
                  <JobsPage />
                </DashboardLayout>
              }
              path="/jobs"
            />
            <Route
              element={<RequirePermission perm={{ parts: ["viewCatalog"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <PurchaseOrdersPage />
                  </DashboardLayout>
                }
                path="/purchase-orders"
              />
              <Route
                element={
                  <DashboardLayout>
                    <SupplierInvoicesPage />
                  </DashboardLayout>
                }
                path="/supplier-invoices"
              />
              <Route
                element={
                  <DashboardLayout>
                    <SupplierInvoiceDetailPage />
                  </DashboardLayout>
                }
                path="/supplier-invoices/:id"
              />
            </Route>
            <Route element={<RequirePermission perm={{ jobs: ["view"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <BusinessPage module="tickets" />
                  </DashboardLayout>
                }
                path="/tickets"
              />
            </Route>
            <Route
              element={<RequirePermission perm={{ settings: ["edit"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <BusinessPage module="messages" />
                  </DashboardLayout>
                }
                path="/messages"
              />
              <Route
                element={
                  <DashboardLayout>
                    <BusinessPage module="agreements" />
                  </DashboardLayout>
                }
                path="/agreements"
              />
            </Route>
            <Route element={<RequirePermission perm={{ inbox: ["view"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <InboxPage />
                  </DashboardLayout>
                }
                path="/inbox"
              />
            </Route>
            <Route element={<RequirePermission perm={{ jobs: ["view"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <TasksPage />
                  </DashboardLayout>
                }
                path="/tasks"
              />
            </Route>
            <Route
              element={
                <DashboardLayout>
                  <JobDetailPage />
                </DashboardLayout>
              }
              path="/jobs/:id"
            />
            <Route
              element={<RequirePermission perm={{ returns: ["viewSelf"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <ReturnsListPage />
                  </DashboardLayout>
                }
                path="/returns"
              />
              <Route
                element={
                  <DashboardLayout>
                    <ReturnDetailPage />
                  </DashboardLayout>
                }
                path="/returns/:id"
              />
            </Route>
            <Route
              element={<RequirePermission perm={{ tradeins: ["view"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <TradeInsPage />
                  </DashboardLayout>
                }
                path="/trade-ins"
              />
            </Route>
            <Route element={<RequirePermission perm={{ loaners: ["view"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <LoanersPage />
                  </DashboardLayout>
                }
                path="/loaners"
              />
            </Route>
            <Route element={<RequirePermission perm={{ jobs: ["view"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <PartRequestsPage />
                  </DashboardLayout>
                }
                path="/part-requests"
              />
            </Route>
            <Route
              element={
                <RequirePermission perm={{ repairs: ["viewCatalog"] }} />
              }
            >
              <Route
                element={
                  <DashboardLayout>
                    <MarketPricesPage />
                  </DashboardLayout>
                }
                path="/market-prices"
              />
            </Route>
            <Route
              element={<RequirePermission perm={{ notifications: ["read"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <NotificationsPage />
                  </DashboardLayout>
                }
                path="/notifications"
              />
            </Route>
            <Route element={<RequirePermission perm={{ jobs: ["view"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <RequestsPage />
                  </DashboardLayout>
                }
                path="/requests"
              />
            </Route>
            <Route element={<RequirePermission perm={{ sales: ["view"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <PosPage />
                  </DashboardLayout>
                }
                path="/pos"
              />
              <Route
                element={
                  <DashboardLayout>
                    <SalesPage />
                  </DashboardLayout>
                }
                path="/sales"
              />
              <Route
                element={
                  <DashboardLayout>
                    <SaleDetailPage />
                  </DashboardLayout>
                }
                path="/sales/:id"
              />
            </Route>
            <Route
              element={<RequirePermission perm={{ parts: ["viewCatalog"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <PartsCatalogPage />
                  </DashboardLayout>
                }
                path="/parts"
              />
              <Route
                element={
                  <DashboardLayout>
                    <SuppliersPage />
                  </DashboardLayout>
                }
                path="/suppliers"
              />
              <Route
                element={
                  <DashboardLayout>
                    <SupplierDetailPage />
                  </DashboardLayout>
                }
                path="/suppliers/:id"
              />
              <Route
                element={
                  <DashboardLayout>
                    <SupplierRmasPage />
                  </DashboardLayout>
                }
                path="/rmas"
              />
            </Route>
            <Route
              element={
                <RequirePermission perm={{ repairs: ["viewCatalog"] }} />
              }
            >
              <Route
                element={
                  <DashboardLayout>
                    <RepairsPage />
                  </DashboardLayout>
                }
                path="/repairs"
              />
            </Route>
            <Route
              element={<RequirePermission perm={{ settings: ["view"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <SettingsPage />
                  </DashboardLayout>
                }
                path="/settings"
              />
              {/* Standalone print sheets — no DashboardLayout chrome so the
                  A4/A5 PDFs stay clean. */}
              <Route element={<PontoInfoPage />} path="/ponto/info" />
              <Route element={<PontoQrPage />} path="/ponto/qr" />
            </Route>
            <Route element={<RequirePermission perm={{ ai: ["access"] }} />}>
              <Route
                element={
                  <DashboardLayout>
                    <AiAnalystLayout>
                      <AiAnalystPage />
                    </AiAnalystLayout>
                  </DashboardLayout>
                }
                path="/ai-analyst"
              />
              <Route
                element={
                  <DashboardLayout>
                    <AiAnalystLayout>
                      <AiMemoriesPage />
                    </AiAnalystLayout>
                  </DashboardLayout>
                }
                path="/ai-analyst/memories"
              />
            </Route>
            <Route
              element={
                <DashboardLayout>
                  <ProfilePage />
                </DashboardLayout>
              }
              path="/profile"
            />
            <Route
              element={
                <DashboardLayout>
                  <ProfilePage />
                </DashboardLayout>
              }
              path="/profile/:userId"
            />
            <Route
              element={<RequirePermission perm={{ customers: ["view"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <CustomersPage />
                  </DashboardLayout>
                }
                path="/customers"
              />
              <Route
                element={
                  <DashboardLayout>
                    <CustomerDetailPage />
                  </DashboardLayout>
                }
                path="/customers/:id"
              />
            </Route>
            <Route
              element={<RequirePermission perm={{ reports: ["viewShop"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <PontoPage />
                  </DashboardLayout>
                }
                path="/ponto"
              />
            </Route>
            <Route
              element={<RequirePermission perm={{ reports: ["viewSelf"] }} />}
            >
              <Route
                element={
                  <DashboardLayout>
                    <ReportsPage />
                  </DashboardLayout>
                }
                path="/reports"
              />
            </Route>
          </Route>
          <Route element={<TrackingPage />} path="/tracking/:jobCode?" />
          <Route element={<SignPage />} path="/sign/:token" />
          <Route element={<PreCheckPage />} path="/pre-check" />
          <Route element={<PreCheckPage embed />} path="/embed/pre-check" />
          <Route element={<HelpPage />} path="/help" />
          <Route element={<NotFoundPage />} path="*" />
        </Routes>
      </Suspense>
    </ChunkErrorBoundary>
  );
}
