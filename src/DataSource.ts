import {
  DataQueryRequest,
  DataQueryResponse,
  DataSourceApi,
  DataSourceInstanceSettings,
  ScopedVars,
  FieldType,
  MutableDataFrame,
} from '@grafana/data';
import { config, getTemplateSrv, TemplateSrv } from '@grafana/runtime';
import cloneDeep from 'lodash/cloneDeep';
import groupBy from 'lodash/groupBy';
import { QueryHandlerFactory } from 'QueryHandlerFactory';
import { Observable, forkJoin, of } from 'rxjs';
import { map } from 'rxjs/operators';
import { ADEAuthHelper } from './auth/ADEAuthHelper';
import { EntAuthHelper } from './auth/EntAuthHelper';
import { BMCDataSourceOptions, BMCDataSourceQuery, InstancePlatform, validQueryType } from './types';

export interface BatchedQueries {
  instance: any;
  optionsVal: DataQueryRequest<BMCDataSourceQuery>;
}

export class BMCDataSource extends DataSourceApi<BMCDataSourceQuery, BMCDataSourceOptions> {
  queryHandler: any;
  instSet: DataSourceInstanceSettings<BMCDataSourceOptions>;
  instPlatform: InstancePlatform;
  static tokenObj: any = { adeJWTToken: '', expiry: null };
  private static authHelper: ADEAuthHelper | EntAuthHelper;
  private readonly INVALID_QUERY_TYPE =
    'Please provide query type value in query json. Query must be start with query type followed by comma. Please refer to documentation for more details.';
  private readonly INVALID_QUERY = 'Please provide a valid query. Please refer to documentation for more details.';
  private readonly EMPTY_QUERY = 'Please provide a non-empty query.';
  private readonly CONST_SOURCE_TYPE = 'sourceType';
  private readonly CONST_FAIL = 'fail';
  private readonly CONST_SUCCESS = 'success';
  private readonly TEST_DS_SUCCESS_MSG = 'Success';

  constructor(
    instanceSettings: DataSourceInstanceSettings<BMCDataSourceOptions>,
    private templateSrv: TemplateSrv = getTemplateSrv(),
    private timeSrv: any,
    private backendSrv: any
  ) {
    super(instanceSettings);
    this.instSet = instanceSettings;
    this.queryHandler = {};

    this.instPlatform = config.bootData.settings.EnvType ? InstancePlatform.ADE : InstancePlatform.ENTERPRISE;
    this.initAuthHelper();
    this.annotations = {
      QueryEditor: AnnotationQueryEditor,
      prepareAnnotation: (json: any) => json,
      // prepareQuery: return the annotation so query() receives it via scopedVars
      prepareQuery: (anno: any) => anno.target || {},
      // processEvents: return the stored events from annotationQuery()
      processEvents: (anno: any, data: any) => {
        // Check if we have stored events from annotationQuery()
        const storedEvents = (this as any).__lastAnnotationEvents;
        if (storedEvents && Array.isArray(storedEvents)) {
          alert(`🟣 processEvents returning ${storedEvents.length} events to Grafana!\n\nEvents will now be displayed on dashboard.`);
          // Clear stored events
          delete (this as any).__lastAnnotationEvents;
          return of(storedEvents);
        }
        alert('🟣 processEvents: No stored events found!');
        return of([]);
      },
    };
    this.templateSrv = getTemplateSrv();
    this.backendSrv = getBackendSrv();
    this.timeSrv = {
      timeRange: (): TimeRange => {
        return getDefaultTimeRange();
      }
    };
  }

  initAuthHelper() {
    if (!BMCDataSource.authHelper) {
      switch (this.instPlatform) {
        case InstancePlatform.ADE: {
          BMCDataSource.authHelper = new ADEAuthHelper();
          BMCDataSource.tokenObj = BMCDataSource.authHelper.initToken(this.backendSrv);
          break;
        }
        case InstancePlatform.ENTERPRISE: {
          BMCDataSource.authHelper = new EntAuthHelper();
          BMCDataSource.authHelper.initToken(this.instSet);
          break;
        }
      }
    }
  }

  validateToken() {
    if (this.instPlatform === InstancePlatform.ENTERPRISE) {
      return BMCDataSource.authHelper.getToken(this.instSet)?.pipe(
        map((token: any) => {
          BMCDataSource.tokenObj = token;
          return token;
        })
      ) || of({});
    }
    return of({});
  }

  async query(options: DataQueryRequest<BMCDataSourceQuery>): Promise<DataQueryResponse> {
    await this.validateToken().toPromise();
    
    // Check if this is an annotation query (Grafana passes annotation in scopedVars)
    const annotation = (options.scopedVars as any)?.__annotation?.value;
    
    if (annotation && options.targets[0]?.refId === 'Anno') {
      const annotationOptions = {
        annotation,
        range: options.range,
        rangeRaw: options.range.raw,
        dashboard: (options as any).dashboard,
      };
      
      const events = await this.annotationQuery(annotationOptions);
      
      // DEBUG: Show event details
      if (events && events.length > 0) {
        const firstEvent = events[0];
        const lastEvent = events[events.length - 1];
        
        // Extract only critical fields
        const eventInfo = {
          time: firstEvent.time,
          text: firstEvent.text?.substring(0, 50),
          tags: firstEvent.tags,
          hasAnnotation: !!firstEvent.annotation
        };
        
        alert(`📊 CRITICAL EVENT INFO:\n\nTotal: ${events.length} events\n\nFirst Event Fields:\n${JSON.stringify(eventInfo, null, 2)}\n\nTIME CHECK:\nDashboard From: ${new Date(options.range.from.valueOf()).toISOString()}\nDashboard To: ${new Date(options.range.to.valueOf()).toISOString()}\n\nFirst Event: ${firstEvent.time ? new Date(firstEvent.time).toISOString() : 'NO TIME FIELD!'}\nLast Event: ${lastEvent.time ? new Date(lastEvent.time).toISOString() : 'NO TIME FIELD!'}\n\nEvents in range? ${firstEvent.time >= options.range.from.valueOf() && lastEvent.time <= options.range.to.valueOf() ? '✅ YES' : '❌ NO'}`);
      } else {
        alert(`❌ No events returned from annotationQuery!`);
      }
      
      // Store events temporarily so processEvents can access them
      (this as any).__lastAnnotationEvents = events;
      
      // Return a dummy DataFrame with one field so Grafana calls processEvents
      // processEvents will return the actual events from __lastAnnotationEvents
      const dummyFrame = new MutableDataFrame({
        fields: [{ name: 'time', type: FieldType.time, values: [Date.now()] }],
      });
      
      return { data: [dummyFrame] };
    }
    
    // // Regular panel query flow
    if (options.range) {
      const range = options.range;
      const from = dateTime(range.from);
      const to = dateTime(range.to);

      this.timeSrv.timeRange = (): TimeRange => ({
        from,
        to,
        raw: range.raw
      });
    }
    const targetsMapping: { [sourceType: string]: BMCDataSourceQuery[] } = groupBy(
      options.targets,
      this.CONST_SOURCE_TYPE
    );

    const mixed: BatchedQueries[] = [];
    for (const sourceType in targetsMapping) {
      if (sourceType === undefined || !validQueryType(sourceType)) {
        return of({ data: [] }).toPromise();
      }

      const query_options = cloneDeep(options);
      query_options.targets = targetsMapping[sourceType];

      const type: BatchedQueries = {
        instance: this.getQueryHandlerInstance(sourceType),
        optionsVal: query_options,
      };

      mixed.push(type);
    }

    const batchQueriesObservable = this.batchQueries(mixed);
    return batchQueriesObservable.pipe(
      map((response: any) => {
        return response;
      })
    ).toPromise();
  }

  batchQueries(queries: BatchedQueries[]): Observable<DataQueryResponse> {
    const finalResult: any[] = [];
    const queryObservables = queries.map((query) => {
      return query.instance.query(query.optionsVal).pipe(
        map((queryResponse: any) => {
          return queryResponse?.data.forEach((item: any) => {
            finalResult.push(item);
            return item;
          });
        })
      );
    });
    return forkJoin(queryObservables).pipe(
      map((responseArr: any) => {
        return { data: finalResult };
      })
    );
  }

  getQueryHandlerInstance(queryType: string): any {
    this.queryHandler[queryType] = QueryHandlerFactory.getDatasource(
      queryType,
      this.instSet,
      this.templateSrv,
      this.timeSrv,
      this.backendSrv
    );
    return this.queryHandler[queryType];
  }

  async metricFindQuery(query: any) {
    var index = query.indexOf(',');
    if (index === -1) {
      return Promise.reject({ status: this.CONST_FAIL, message: this.INVALID_QUERY });
    }

    var queryArr = [query.slice(0, index), query.slice(index + 1)];
    const queryType: string = queryArr[0].trim().toLowerCase();
    const queryString: string = queryArr[1];

    if (!validQueryType(queryType)) {
      return Promise.reject({ status: this.CONST_FAIL, message: this.INVALID_QUERY_TYPE });
    } else if (queryString === '') {
      return Promise.reject({ status: this.CONST_FAIL, message: this.EMPTY_QUERY });
    }

    await this.validateToken()?.toPromise();

    const queryHandlerInstance = this.getQueryHandlerInstance(queryType);
    return queryHandlerInstance.metricFindQuery(queryString);
  }

  async annotationQuery(options: any): Promise<any> {
    if (options.annotation.selectedType) {
      await this.validateToken()?.toPromise();
      const queryHandlerInstance = this.getQueryHandlerInstance(options.annotation.selectedType);
      return queryHandlerInstance.annotationQuery(options);
    } else {
      throw new Error('selectedType not present.');
    }
  }

  interpolateVariablesInQueries(queries: BMCDataSourceQuery[], scopedVars: ScopedVars): BMCDataSourceQuery[] {
    return queries.map((query: BMCDataSourceQuery) => {
      const queryHandlerInstance = this.getQueryHandlerInstance(query[this.CONST_SOURCE_TYPE]);
      return queryHandlerInstance.interpolateVariablesInQueries
        ? queryHandlerInstance.interpolateVariablesInQueries([query], scopedVars)[0]
        : query;
    });
  }

  async testDatasource() {
    /*TODO*/

    // Implement a health check for your data source.
    return {
      status: this.CONST_SUCCESS,
      message: this.TEST_DS_SUCCESS_MSG,
    };
  }
}
