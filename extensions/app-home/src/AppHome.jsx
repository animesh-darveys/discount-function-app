import {render} from 'preact';
import {LocationProvider, ErrorBoundary, Router, Route} from 'preact-iso';

import HomePage from './pages/HomePage.jsx';
import FaqPage from './pages/FaqPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';
import OffersPage from './pages/OffersPage.jsx';
import CashbackPage from './pages/CashbackPage.jsx';
import NotFoundPage from './pages/NotFoundPage.jsx';

export default async () => {
  render(<App />, document.body);
};

function App() {
  return (
    <LocationProvider>
      <s-app-nav>
        <s-link href="/offers">Storefront offers</s-link>
        <s-link href="/cashback">Cashback</s-link>
        <s-link href="/settings">Settings</s-link>
      </s-app-nav>
      <ErrorBoundary>
        <Router>
          <Route path="/" component={HomePage} />
          <Route path="/faq/:id" component={FaqPage} />
          <Route path="/offers" component={OffersPage} />
          <Route path="/cashback" component={CashbackPage} />
          <Route path="/settings" component={SettingsPage} />
          <Route default component={NotFoundPage} />
        </Router>
      </ErrorBoundary>
    </LocationProvider>
  );
}
